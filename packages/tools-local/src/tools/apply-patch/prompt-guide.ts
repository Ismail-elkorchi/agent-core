export const APPLY_PATCH_PROMPT_GUIDE = `One operation per path. Replace existing content with Update File. Never split deletion and re-creation across calls. For moves put "*** Move to: new/path" immediately after Update File. Each hunk starts with @@. Include a change unless moving. Context-only hunks check staged text in order and cannot disambiguate edits. Prefix exact context with a space, omit display line numbers and use enough context or @@ labels to locate edits. "*** End of File" anchors a hunk to EOF.`;

export const RAW_PATCH_PROMPT_GUIDE = `Send raw patch text with file paths, without JSON or git diff headers.

*** Begin Patch
*** Add File: new/path
+new file line
*** Update File: existing/path
@@ optional context label
 unchanged context
-old line
+replacement line
*** Delete File: obsolete/path
*** End Patch

${APPLY_PATCH_PROMPT_GUIDE}`;
