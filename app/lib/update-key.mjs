/**
 * The public keys that updates may be signed with (Ed25519, as base64url). tools/signing.mjs puts the owner's key here.
 * Without any, CaelisLux doesn't look for updates. To change the key, one version has to know the old and the new one.
 */
export const UPDATE_KEYS = Object.freeze(['VmY17R5mQmt6et5jZk9h0sT29eV6J-wfMDzybmUTNt4']);
