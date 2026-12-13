/** Closing is safe only after local recorder finalization and confirmed upload completion. */
export function localUploadFinished(finishing: boolean, upload: { idle: boolean } | null): boolean {
  return !finishing && upload?.idle === true;
}
