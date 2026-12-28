import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { fromBase64Url } from '../../../shared/crypto.mjs';
import { cleanName } from '../../../shared/text.mjs';
import { greet } from './chat.mjs';
import { friendshipKey, isGateKey, keyOfAddress, newGateKey, onionFromSeed, signAsAddress, signedByAddress } from './keys.mjs';
import { WireError } from './wire.mjs';

/**
 * Two people become friends. Both are connected with the key from the one-time code. SECURITY.md describes the steps:
 * first a fingerprint of each card, then the cards, then both save and tell each other.
 */

const LABEL = 'CaelisLux friend card v1';
const broken = () => new WireError('Something unexpected came.', 'broken');
const seal = (card) => createHash('sha256').update(`CaelisLux friend card ${card}`).digest();

/**
 * `side` is 'maker' for the one who made the code, 'guest' for the other. `seed` belongs to this device's Tor address.
 * Returns { name, address, gate, theirGate, friendship }: `gate` is the key for getting to the friend, and with
 * `theirGate` the friend gets to us. `onCard()` is called once the code counts as used.
 */
export async function exchangeCards(wire, { side, app, name, seed, onCard = () => {}, timeoutMs = 30_000 }) {
  const other = side === 'maker' ? 'guest' : 'maker';
  await greet(wire, { app, side, timeoutMs });
  const { address } = onionFromSeed(seed);
  const gate = newGateKey();
  const secret = randomBytes(32);
  const parts = { address, gate: gate.publicKey.toString('base64url'), secret: secret.toString('base64url'), name };
  // Signed for this connection and this side only, so nobody can show someone else's card as their own.
  const about = (from, card) => [wire.fingerprint(), from, card.address, card.gate, card.secret, card.name];
  const card = JSON.stringify({ ...parts, proof: signAsAddress(seed, LABEL, about(side, parts)) });

  wire.send({ t: 'seal', seal: seal(card).toString('base64url') });
  const { message: first } = await wire.next({ timeoutMs });
  const promised = first?.t === 'seal' && fromBase64Url(first.seal, 32);
  if (!promised) throw broken();
  onCard();
  wire.send({ t: 'card', card });
  const { message: second } = await wire.next({ timeoutMs });
  if (second?.t !== 'card' || typeof second.card !== 'string' || !timingSafeEqual(seal(second.card), promised)) throw broken();
  let theirs;
  try { theirs = JSON.parse(second.card); } catch { throw broken(); }
  const theirSecret = fromBase64Url(theirs?.secret, 32);
  const theirGate = fromBase64Url(theirs?.gate, 32);
  if (!theirSecret || !theirGate || !isGateKey(theirGate) || typeof theirs.name !== 'string' || !keyOfAddress(theirs.address) || theirs.address === address ||
      !signedByAddress(theirs.address, theirs.proof, LABEL, about(other, theirs))) throw broken();

  const sides = { [side]: { address, secret }, [other]: { address: theirs.address, secret: theirSecret } };
  return { name: cleanName(theirs.name) ?? 'Friend', address: theirs.address, gate: gate.privateKey, theirGate: Buffer.from(theirGate), friendship: friendshipKey(sides.maker, sides.guest) };
}

/** Both have saved the friend. Only then does the chat begin, on the same connection. */
export async function confirmKept(wire, { timeoutMs = 30_000 } = {}) {
  wire.send({ t: 'kept' });
  const { message } = await wire.next({ timeoutMs });
  if (message?.t !== 'kept') throw broken();
}
