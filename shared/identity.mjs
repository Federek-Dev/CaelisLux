import { deriveSecret, randomBytes, sha256, signingKey, toBase64Url, fromBase64Url } from './crypto.mjs';
import { SIGN, deviceApprovalParts } from './protocol.mjs';

/**
 * Who you are. The app keeps two secrets on your device:
 *  - the account secret: the same on all your devices once you link them,
 *  - the device secret: only on this device, so a lost phone can be removed later without losing the account.
 *
 * Every server gets keys of its own, made from these secrets and the server's ID. Two hosts who compare their
 * member lists can't tell that a member of one is also a member of the other.
 */

export function newSecrets() {
  return { account: toBase64Url(randomBytes(32)), device: toBase64Url(randomBytes(32)) };
}

/** A server's ID: the hash of its public key. Invite links carry it. */
export async function serverIdOf(publicText) {
  const key = fromBase64Url(publicText, 32);
  return key ? toBase64Url(await sha256(key)) : null;
}

/** Your keys for one server, with the account key's approval of this device. */
export async function keysForServer(secrets, serverId) {
  const accountSecret = fromBase64Url(secrets?.account, 32);
  const deviceSecret = fromBase64Url(secrets?.device, 32);
  if (!accountSecret || !deviceSecret || !fromBase64Url(serverId, 32)) throw new TypeError('The account keys are damaged.');
  const account = await signingKey(await deriveSecret(accountSecret, `CaelisLux account v1 ${serverId}`));
  const device = await signingKey(await deriveSecret(deviceSecret, `CaelisLux device v1 ${serverId}`));
  const approval = await account.sign(SIGN.device, deviceApprovalParts({ serverId, account: account.publicText, device: device.publicText }));
  return { account, device, approval };
}
