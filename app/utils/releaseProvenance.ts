import type { ReleaseProvenance } from "@/types/api";

/** Copy only the identity fields shared by acceptances and saved analyses. */
export function readReleaseProvenance(
  value: unknown,
): ReleaseProvenance | null {
  if (
    !value ||
    typeof value !== "object" ||
    !("release_id" in value) ||
    typeof value.release_id !== "string" ||
    !value.release_id.trim() ||
    !("declaration_digest" in value) ||
    typeof value.declaration_digest !== "string" ||
    !/^[0-9a-f]{64}$/.test(value.declaration_digest)
  )
    return null;
  return {
    release_id: value.release_id,
    declaration_digest: value.declaration_digest,
  };
}
