const { ValidationError } = require('./validation');

// Public addresses from the old published build. Never log these next to a key.
const BLOCKED_ADDRESSES = Object.freeze([
  'FLAgPA3VzRhAC8auZAoS4FNeqah4vKuf5CEL49i2SMcy'
]);

const blocked = new Set(BLOCKED_ADDRESSES);

function isBlockedAddress(address) {
  const text = typeof address === 'string' ? address.trim() : '';
  return text !== '' && blocked.has(text);
}

function blockReason(address, action) {
  const verb = action === 'fund' ? 'be funded' : (action === 'launch' ? 'launch' : 'trade');
  return `Wallet ${address} is blocklisted and cannot ${verb}. It was published with an old build and must not be funded or used to trade.`;
}

function assertSpendAllowed(address, action = 'trade') {
  if (!isBlockedAddress(address)) return;
  const err = new ValidationError(blockReason(address, action));
  err.code = 'BLOCKED_WALLET';
  throw err;
}

module.exports = {
  BLOCKED_ADDRESSES,
  isBlockedAddress,
  blockReason,
  assertSpendAllowed
};
