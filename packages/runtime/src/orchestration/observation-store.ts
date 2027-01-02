import { contextControlRole } from '../context/recovery.js';
import { textRange } from '../history/reader.js';
import { resolveToolModelContent, storedToolObservation, type StoredToolObservation } from './observation-source.js';
import { randomUUID } from 'node:crypto';
import {
  redactJson,
  type ArtifactRepository,
  type PublicArtifactRef
} from '@agent-core/persistence';
import { parseJsonValue, type JsonObject, type JsonValue } from '@agent-core/json';
import type { ModelImage } from '@agent-core/model';
import {
  decodeOwnedToolObservationForPersistence,
  encodeToolObservation,
  updateToolObservation,
  defaultToolModelContent,
  toolModelContentFacts,
  decodeToolContent,
  serializeToolModelContent,
  recordObservedFacts,
  type ObservedFactRecord,
  type ToolContent,
  type ToolCall,
  type ToolDefinition,
  type ToolObservation
} from '@agent-core/tools';

export interface CommittedToolObservation {
  readonly id: string;
  readonly turnIndex: number;
  readonly call: ToolCall;
  readonly toolName: string;
  readonly canonicalSnapshot?: JsonValue;
  readonly tool: ToolDefinition | undefined;
  readonly fullObservation?: ToolObservation;
  readonly original: StoredToolObservation;
  readonly durableObservation?: ToolObservation;
  readonly modelContent: readonly ToolContent[];
  readonly modelContentRef?: PublicArtifactRef;
  readonly canonicalArtifact?: PublicArtifactRef;
  readonly durableStorageDegraded?: { readonly message: string };
  readonly createdAt: string;
}
export interface ToolObservationRecord extends CommittedToolObservation {
  readonly modelText: string;
  readonly modelImages: readonly ModelImage[];
  readonly imageArtifacts: readonly PublicArtifactRef[];
  readonly observedFacts: readonly ObservedFactRecord[];
}

/** Original storage and delivered content have independent, explicit boundaries. */
export class ObservationStore {
  private readonly artifacts: ArtifactRepository | undefined;
  private readonly resizedPresentationArtifacts = new WeakMap<CommittedToolObservation, PublicArtifactRef>();
  private readonly maxPresentationBytes: number | undefined;
  private readonly maxControlBytes: number | undefined;
  constructor(options: {
    readonly maxControlBytes?: number;
    readonly artifacts?: ArtifactRepository;
    /** UTF-8 bytes of delivered text and artifact references; image admission remains model-owned. */
    readonly maxPresentationBytes?: number;
  } = {}) {
    this.artifacts = options.artifacts;
    this.maxControlBytes = options.maxControlBytes;
    this.maxPresentationBytes = options.maxPresentationBytes;
    if (this.maxPresentationBytes !== undefined &&
        (!Number.isSafeInteger(this.maxPresentationBytes) || this.maxPresentationBytes < 1024))
      throw new RangeError('Tool presentation allowance must be an integer of at least 1024 bytes.');
  }
  async commitToolObservation(input: {
    readonly turnIndex: number;
    readonly call: ToolCall;
    readonly canonicalSnapshot?: JsonValue;
    readonly tool: ToolDefinition | undefined;
    readonly observation: ToolObservation;
    readonly modelInputModalities?: readonly string[];
  }): Promise<CommittedToolObservation> {
    const durableObservation = await transformToolObservationForDurability(input.observation);
    const bytes = new TextEncoder().encode(serializeObservation(durableObservation));
    let canonicalArtifact: PublicArtifactRef | undefined;
    let durableStorageDegraded: { readonly message: string } | undefined;
    if (bytes.byteLength > 256 * 1024) {
      try {
        if (!this.artifacts)
          throw new Error('Original observation artifact storage is unavailable.');
        canonicalArtifact = await this.artifacts.store({
          label: `${input.call.name}-observation`,
          content: bytes,
          mediaType: 'application/json',
          description: 'Original redacted structured observation.'
        });
      } catch (error) {
        durableStorageDegraded = Object.freeze({
          message: error instanceof Error ? error.message : String(error)
        });
      }
    }
    const modelInputModalities = input.modelInputModalities ?? ['text'];
    const observation = durableObservation;
    let selected: readonly ToolContent[];
    try {
      selected = decodeToolContent(
        input.tool?.buildModelContent
          ? input.tool.buildModelContent({
              call: input.call,
              input: input.canonicalSnapshot,
              observation
            })
          : defaultToolModelContent(observation)
      );
    } catch {
      // A formatter failure cannot change invocation or domain outcome.
      selected = defaultToolModelContent(observation);
    }
    const filtered = selected.map((part): ToolContent =>
      part.type === 'image' && !modelInputModalities.includes('image')
        ? { type: 'artifact', artifact: part.artifact }
        : part
    );
    const unsupported =
      selected.some((part) => part.type === 'image') && !modelInputModalities.includes('image');
    const selectedContent = decodeToolContent(
      redactJson(
        parseJsonValue(
          [
            ...filtered,
            ...(typeof durableObservation.metadata?.redactions === 'number' &&
            durableObservation.metadata.redactions > 0
              ? [{ type: 'text', text: 'Sensitive values were redacted from this observation.' }]
              : []),
            ...(unsupported
              ? [
                  {
                    type: 'text',
                    text: 'Image input is unavailable for this model; the original images remain available as artifacts.'
                  }
                ]
              : []),
            ...(durableStorageDegraded
              ? [
                  {
                    type: 'text',
                    text: `Original artifact storage unavailable: ${durableStorageDegraded.message}`
                  }
                ]
              : [])
          ],
          {
            maxDepth: 64,
            maxCollectionEntries: 100000,
            maxStringBytes: 8000000,
            maxTotalBytes: 16000000
          }
        )
      ).value
    );
    const presentationCauses = unsupported ? ['unsupported_modality'] : [];
    let modelContent = decodeToolContent([
      ...selectedContent,
      ...toolModelContentFacts(durableObservation, presentationCauses.length
        ? { coverage: 'partial', causes: presentationCauses }
        : { coverage: 'complete' })
    ]);
    // Only derived presentation changes. The original result, execution state,
    // coverage and selected full presentation remain independently retrievable.
    const maxBytes = contextControlRole(input.tool) ? this.maxControlBytes ?? this.maxPresentationBytes : this.maxPresentationBytes;
    if (maxBytes !== undefined && Buffer.byteLength(serializeToolModelContent(modelContent)) > maxBytes) {
      try {
        modelContent = (await this.boundedPresentation({
          toolName: input.call.name, selected: selectedContent, observation: durableObservation,
          maxBytes, causes: presentationCauses,
          requireByteLimit: true,
          notice: `Delivery limit ${String(maxBytes)} bytes. Read the attached artifact for the full result.${durableStorageDegraded ? ' Original observation storage is unavailable; the presentation artifact does not replace the original structured observation.' : ''}`
        })).modelContent;
      } catch (error) {
        // Failure to preserve the selected original is not permission to discard it.
        // Keep its full delivery; context admission can then report the real blocker.
        durableStorageDegraded = Object.freeze({ message: error instanceof Error ? error.message : String(error) });
      }
    }
    const modelContentBytes = new TextEncoder().encode(JSON.stringify(modelContent));
    let modelContentRef: PublicArtifactRef | undefined;
    // One immutable content artifact is shared by settlement, outcome history,
    // and publication; the journal records references rather than duplicate text.
    if (this.artifacts || modelContentBytes.byteLength > 256 * 1024) {
      try {
        if (!this.artifacts) throw new Error('Model content artifact storage is unavailable.');
        modelContentRef = await this.artifacts.store({
          label: `${input.call.name}-model-content`,
          content: modelContentBytes,
          mediaType: 'application/json',
          description: 'Exact selected tool model content.'
        });
      } catch (error) {
        durableStorageDegraded = {
          message: error instanceof Error ? error.message : String(error)
        };
        // Small content remains safely inline if artifact persistence fails.
        if (modelContentBytes.byteLength > 256 * 1024) modelContent = decodeToolContent([
          {
            type: 'text',
            text: `${durableObservation.summary}\nDetailed model content is unavailable because storage failed: ${durableStorageDegraded.message.slice(0, 1000)}.`
          },
          ...toolModelContentFacts(durableObservation, {
            coverage: 'partial', causes: [...presentationCauses, 'storage_failure']
          })
        ]);
      }
    }
    const source = storedToolObservation(durableObservation, canonicalArtifact);
    const original: StoredToolObservation =
      bytes.byteLength > 256 * 1024 && !canonicalArtifact
        ? Object.freeze({
            storage: 'unavailable',
            kind: source.kind,
            summary: source.summary,
            digest: source.digest,
            coverage: source.coverage,
            ...(source.execution ? { execution: source.execution } : {}),
            bytes: bytes.byteLength,
            message:
              durableStorageDegraded?.message.slice(0, 1000) ?? 'Original storage is unavailable.'
          })
        : source;
    // Unavailable original data is recorded as loss, never as invented structured output.
    return Object.freeze({
      id: `obs_${randomUUID()}`,
      turnIndex: input.turnIndex,
      call: input.call,
      toolName: input.call.name,
      tool: input.tool,
      ...(input.canonicalSnapshot === undefined
        ? {}
        : { canonicalSnapshot: input.canonicalSnapshot }),
      ...(original.storage === 'unavailable'
        ? {}
        : { fullObservation: input.observation, durableObservation }),
      modelContent,
      ...(modelContentRef ? { modelContentRef } : {}),
      original,
      ...(canonicalArtifact ? { canonicalArtifact } : {}),
      ...(durableStorageDegraded ? { durableStorageDegraded } : {}),
      createdAt: new Date().toISOString()
    });
  }
  /** One artifact-backed presentation path for initial delivery and capacity-driven resizing. */
  private async boundedPresentation(input: {
    readonly toolName: string;
    readonly selected: readonly ToolContent[];
    readonly observation: ToolObservation;
    readonly maxBytes: number;
    readonly causes?: readonly string[];
    readonly requireByteLimit?: boolean;
    readonly artifact?: PublicArtifactRef;
    readonly notice?: string;
  }): Promise<{ readonly modelContent: readonly ToolContent[]; readonly artifact: PublicArtifactRef }> {
    if (!this.artifacts) throw new Error('Bounded presentation requires original artifact storage.');
    const artifact = input.artifact ?? await this.artifacts.store({
      label: `${input.toolName}-full-model-content`,
      content: new TextEncoder().encode(JSON.stringify(input.selected)),
      mediaType: 'application/json',
      description: 'Complete redacted selected presentation before the explicit delivery excerpt.'
    });
    const notice = `${serializeToolModelContent(toolModelContentFacts(input.observation, {
      coverage: 'partial', causes: [...input.causes ?? [], 'presentation_limit']
    }))}\n${input.notice ?? 'Read the attached artifact for the full result.'}`;
    const suffix: readonly ToolContent[] = [
      { type: 'text', text: notice },
      ...input.selected.filter(part => part.type === 'image'),
      { type: 'artifact', artifact }
    ];
    const reserved = Buffer.byteLength(serializeToolModelContent(suffix)) + 2;
    if (input.requireByteLimit && reserved > input.maxBytes)
      throw new Error('Presentation metadata alone exceeds the delivery allowance.');
    const excerpt = textRange(serializeToolModelContent(input.selected), 0, Math.max(0, input.maxBytes - reserved)).text;
    return { artifact, modelContent: decodeToolContent([
      ...excerpt ? [{ type: 'text' as const, text: excerpt }] : [], ...suffix
    ]) };
  }

  private async selectedContent(committed: CommittedToolObservation): Promise<readonly ToolContent[]> {
    return committed.modelContentRef
      ? resolveToolModelContent({ modelContentRef: committed.modelContentRef }, this.artifacts)
      : committed.modelContent;
  }

  /** Select a smaller derived delivery without changing the settled observation. */
  async resizeToolObservation(
    committed: CommittedToolObservation,
    maxBytes: number
  ): Promise<CommittedToolObservation> {
    if (!this.artifacts || !committed.durableObservation) return committed;
    const selected = await this.selectedContent(committed);
    if (Buffer.byteLength(serializeToolModelContent(selected)) <= maxBytes) return committed;
    try {
      const artifact = this.resizedPresentationArtifacts.get(committed);
      const bounded = await this.boundedPresentation({
        toolName: committed.toolName, selected, observation: committed.durableObservation, maxBytes,
        ...(artifact ? { artifact } : {})
      });
      this.resizedPresentationArtifacts.set(committed, bounded.artifact);
      const modelContent = bounded.modelContent;
      const rest = { ...committed };
      delete rest.modelContentRef;
      return Object.freeze({ ...rest, modelContent });
    } catch {
      // Failed preservation cannot authorize omission; exact admission decides.
      return committed;
    }
  }

  async referenceToolImages(committed: CommittedToolObservation): Promise<CommittedToolObservation> {
    const content = await this.selectedContent(committed);
    if (!content.some(part => part.type === 'image')) return committed;
    const rest = { ...committed };
    delete rest.modelContentRef;
    return Object.freeze({ ...rest, modelContent: decodeToolContent([
      ...content.map(part => part.type === 'image' ? { type: 'artifact', artifact: part.artifact } : part),
      { type: 'text', text: 'Image delivery failed. Images are referenced as artifacts. Request a smaller image to inspect it.' }
    ]) });
  }

  async projectToolObservation(
    committed: CommittedToolObservation
  ): Promise<ToolObservationRecord> {
    const modelContent = await this.selectedContent(committed);
    const imageParts = modelContent.filter((part) => part.type === 'image');
    const modelImages = await Promise.all(
      imageParts.map(async (part): Promise<ModelImage> => {
        if (!this.artifacts) throw new Error('Image artifact storage is unavailable.');
        return {
          type: 'bytes',
          data: await this.artifacts.readVerified(part.artifact),
          mediaType: part.artifact.mediaType as `image/${string}`,
          detail: part.detail
        };
      })
    );
    return Object.freeze({
      ...committed,
      modelContent,
      modelText: serializeToolModelContent(modelContent),
      modelImages: Object.freeze(modelImages),
      imageArtifacts: Object.freeze(imageParts.map((part) => part.artifact)),
      observedFacts: Object.freeze(
        recordObservedFacts(committed.durableObservation?.observedFacts, {
          observationId: committed.id,
          toolName: committed.toolName,
          createdAt: committed.createdAt
        })
      )
    });
  }
}

export async function transformToolObservationForDurability(
  observation: ToolObservation,
  options: { readonly artifacts?: ArtifactRepository; readonly retainUnredacted?: boolean } = {}
): Promise<ToolObservation> {
  const canonical = observation;
  const redacted = redactJson(encodeToolObservation(canonical));
  if (!isJsonObject(redacted.value)) throw new Error('Redacted tool observation is invalid.');
  let durable = decodeOwnedToolObservationForPersistence(redacted.value);
  if (redacted.redactions > 0 && options.retainUnredacted && options.artifacts) {
    const protectedArtifact = await options.artifacts.storeProtected({
      label: 'protected-tool-observation',
      content: new TextEncoder().encode(`${serializeObservation(canonical)}\n`),
      mediaType: 'application/json; charset=utf-8',
      description: 'Protected unredacted tool observation.'
    });
    durable = updateToolObservation(durable, {
      metadata: { ...(durable.metadata ?? {}), redactions: redacted.redactions, protectedArtifact }
    });
  } else if (redacted.redactions > 0) {
    durable = updateToolObservation(durable, {
      metadata: { ...(durable.metadata ?? {}), redactions: redacted.redactions }
    });
  }
  return durable;
}

/** Generic result-content assembly. It is intentionally independent of tool names. */
export function filterToolResultContentForModel(
  observation: ToolObservation,
  modelInputModalities: readonly string[]
): ToolObservation {
  if (
    !observation.content?.some((item) => item.type === 'image') ||
    modelInputModalities.includes('image')
  )
    return observation;
  const hiddenImages = observation.content.filter((item) => item.type === 'image');
  const content = observation.content.map((item) =>
    item.type === 'image'
      ? Object.freeze({ type: 'artifact' as const, artifact: item.artifact })
      : item
  );
  return updateToolObservation(observation, {
    summary: `${observation.summary} ${String(hiddenImages.length)} image${hiddenImages.length === 1 ? '' : 's'} exist as public artifacts but were not attached because the active model does not support image input.`,
    content,
    metadata: {
      ...(observation.metadata ?? {}),
      modelContentFilter: {
        unsupportedModality: 'image',
        convertedToArtifactMetadata: hiddenImages.map((item) => item.artifact)
      }
    }
  });
}

function serializeObservation(observation: ToolObservation): string {
  return JSON.stringify(encodeToolObservation(observation));
}
function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
