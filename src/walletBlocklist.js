const { ValidationError } = require('./validation');

// Public addresses from the old published build. Never log these next to a key.
// The first address is the leaked master. The rest are the six sub-wallets
// that were published with it. Launching or funding any of them is refused.
const BLOCKED_ADDRESSES = Object.freeze([
  'FLAgPA3VzRhAC8auZAoS4FNeqah4vKuf5CEL49i2SMcy',
  'B34nqTN8ShriKW1gVqvJomn2pjkR3bPxrTxQewEK1Zjb',
  '3cG7JidV6ssGugokAzm63pvThQhpbCiZTNcEBG3UqEe1',
  'Eqj7HGCRomtQTQyS8FiRm6wdSq5AaYpVSd6Zr6jVPvCF',
  'Eitydr65s4jR3TXPMeEGwFKbMoLZs4BDdpZquDfS6Pik',
  'FEoLLKrF1eYXm2xTkaLWkcRVmv3rrEh7AN7N37SjoGHN',
  'Gdio8kW3pYn3hg5N39TR9k4JJ9dfYfsvRfYsZGkYLFai'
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
