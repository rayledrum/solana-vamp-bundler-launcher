const { PublicKey } = require('@solana/web3.js');
const { decodeTokenAmount } = require('./subscriptionBook');
const { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } = require('@solana/spl-token');

const CLASSIC_TOKEN_PROGRAM = TOKEN_PROGRAM_ID.toBase58();
const TOKEN_2022_PROGRAM = TOKEN_2022_PROGRAM_ID.toBase58();
const PUMP_SUPPLY_UI = 1_000_000_000;
const mintProgramCache = new Map();
const mintSupplyCache = new Map();

function programFromOwner(owner) {
  const id = owner && owner.toBase58 ? owner.toBase58() : String(owner || '');
  if (id === TOKEN_2022_PROGRAM) return TOKEN_2022_PROGRAM_ID;
  return TOKEN_PROGRAM_ID;
}

async function resolveMintTokenProgram(connection, mint) {
  const key = String(mint || '');
  if (!key) return TOKEN_PROGRAM_ID;
  if (mintProgramCache.has(key)) return mintProgramCache.get(key);
  const info = await connection.getAccountInfo(new PublicKey(key), 'confirmed');
  if (!info || !info.owner) return TOKEN_PROGRAM_ID;
  const program = programFromOwner(info.owner);
  const id = info.owner.toBase58 ? info.owner.toBase58() : String(info.owner);
  if (id === TOKEN_2022_PROGRAM || id === CLASSIC_TOKEN_PROGRAM) mintProgramCache.set(key, program);
  return program;
}

function ataAddress(owner, mint, programId) {
  const program = programId
    ? (programId.toBase58 ? programId : new PublicKey(programId))
    : TOKEN_PROGRAM_ID;
  return getAssociatedTokenAddressSync(
    new PublicKey(mint),
    new PublicKey(owner),
    false,
    program
  ).toBase58();
}

function accountKeysFromTransaction(tx) {
  const message = tx && tx.transaction && tx.transaction.message;
  if (!message) return [];
  if (typeof message.getAccountKeys === 'function') {
    const loaded = message.getAccountKeys({
      accountKeysFromLookups: tx.meta && tx.meta.loadedAddresses
    });
    const keys = loaded.staticAccountKeys.map(key => key.toBase58());
    const lookups = tx.meta && tx.meta.loadedAddresses;
    (lookups && lookups.writable || []).forEach(key => keys.push(key.toBase58()));
    (lookups && lookups.readonly || []).forEach(key => keys.push(key.toBase58()));
    return keys;
  }
  return (message.staticAccountKeys || message.accountKeys || []).map(key => key.toBase58 ? key.toBase58() : String(key));
}

// Positive means the wallet lost SOL (a buy, fees, and new token-account rent).
function solSpentFromMeta(meta, accountKeys, owner) {
  if (!meta || !Array.isArray(accountKeys)) return null;
  const index = accountKeys.indexOf(owner);
  if (index < 0) return null;
  const pre = meta.preBalances[index];
  const post = meta.postBalances[index];
  if (!Number.isFinite(pre) || !Number.isFinite(post)) return null;
  return (pre - post) / 1e9;
}

function tokenChangeFromMeta(meta, owner, mint) {
  const find = (rows) => (rows || []).find(row => row && row.owner === owner && row.mint === mint);
  const pre = find(meta && meta.preTokenBalances);
  const post = find(meta && meta.postTokenBalances);
  const ui = (row) => {
    if (!row || !row.uiTokenAmount) return 0;
    const text = row.uiTokenAmount.uiAmountString;
    const value = text != null ? Number(text) : Number(row.uiTokenAmount.uiAmount);
    return Number.isFinite(value) ? value : 0;
  };
  const preUi = ui(pre);
  const postUi = ui(post);
  return {
    preUi,
    postUi,
    delta: postUi - preUi,
    programId: (post || pre) && (post || pre).programId || null
  };
}

function noTokensMessage(address, mint) {
  return `No tokens found for ${address} on ${mint}. Checked Token-2022 and classic token accounts.`;
}

async function readMintSupply(connection, mint) {
  const key = String(mint || '');
  if (!key) return { ui: PUMP_SUPPLY_UI, decimals: 6, source: 'default' };
  if (mintSupplyCache.has(key)) return mintSupplyCache.get(key);
  let result = { ui: PUMP_SUPPLY_UI, decimals: 6, source: 'default' };
  try {
    const supply = await connection.getTokenSupply(new PublicKey(key), 'confirmed');
    const text = supply && supply.value && (supply.value.uiAmountString != null ? supply.value.uiAmountString : supply.value.uiAmount);
    const ui = Number(text);
    const decimals = Number(supply && supply.value && supply.value.decimals);
    if (Number.isFinite(ui) && ui > 0) {
      result = { ui, decimals: Number.isFinite(decimals) ? decimals : 6, source: 'mint' };
    }
  } catch (err) {
    result = { ui: PUMP_SUPPLY_UI, decimals: 6, source: 'default' };
  }
  mintSupplyCache.set(key, result);
  return result;
}

function tokenPrograms() {
  return [TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID];
}

function accountData(info) {
  if (!info || info.data == null) return null;
  if (info.data.parsed) return null;
  return info.data;
}

async function readMintTokenBalances(connection, owners, mint) {
  const list = (owners || []).map(owner => String(owner || '')).filter(Boolean);
  const balances = new Map();
  if (!list.length) return balances;
  if (connection && typeof connection.getMultipleAccountsInfo === 'function') {
    try {
      const supply = await readMintSupply(connection, mint);
      const decimals = supply.decimals || 6;
      const preferred = await resolveMintTokenProgram(connection, mint);
      const programs = [preferred, ...tokenPrograms().filter(program => !program.equals(preferred))];
      const found = new Map();
      for (const program of programs) {
        const atas = list.map(owner => new PublicKey(ataAddress(owner, mint, program)));
        const infos = await connection.getMultipleAccountsInfo(atas, 'confirmed');
        if (!Array.isArray(infos) || infos.length !== list.length) continue;
        list.forEach((owner, index) => {
          const data = accountData(infos[index]);
          if (!data) return;
          const raw = decodeTokenAmount(data);
          const ui = raw / (10 ** decimals);
          const prev = found.get(owner);
          if (!prev || ui > prev.ui) {
            found.set(owner, {
              ui,
              raw: String(raw),
              decimals,
              programId: program.toBase58()
            });
          }
        });
        if ([...found.values()].some(row => row.ui > 0)) break;
      }
      if (found.size) {
        list.forEach(owner => {
          balances.set(owner, found.get(owner) || {
            ui: 0,
            raw: '0',
            decimals,
            programId: preferred.toBase58()
          });
        });
        return balances;
      }
    } catch (err) {
      // Fall through to a parsed read of both token programs.
    }
  }
  for (const owner of list) {
    balances.set(owner, await readOwnerTokenBalance(connection, owner, mint));
  }
  return balances;
}

async function parsedTokenAccounts(connection, owner, filter) {
  return connection.getParsedTokenAccountsByOwner(new PublicKey(owner), filter, 'confirmed');
}

async function readOwnerTokenBalance(connection, owner, mint) {
  const wanted = String(mint || '');
  let raw = 0n;
  let decimals = 6;
  let programId = null;
  const seen = new Set();
  const filters = [
    { programId: TOKEN_2022_PROGRAM_ID },
    { programId: TOKEN_PROGRAM_ID },
    { mint: new PublicKey(wanted) }
  ];
  for (const filter of filters) {
    let response;
    try {
      response = await parsedTokenAccounts(connection, owner, filter);
    } catch (err) {
      continue;
    }
    for (const item of (response && response.value) || []) {
      const info = item && item.account && item.account.data && item.account.data.parsed && item.account.data.parsed.info;
      if (!info) continue;
      if (info.mint && String(info.mint) !== wanted) continue;
      const id = item.pubkey && item.pubkey.toBase58 ? item.pubkey.toBase58() : '';
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      raw += BigInt(info.tokenAmount.amount);
      decimals = Number(info.tokenAmount.decimals) || decimals;
      programId = item.account.owner && item.account.owner.toBase58
        ? item.account.owner.toBase58()
        : (filter.programId ? filter.programId.toBase58() : programId);
    }
    if (raw > 0n) break;
  }
  return {
    ui: Number(raw) / (10 ** decimals),
    raw: raw.toString(),
    decimals,
    programId
  };
}

module.exports = {
  CLASSIC_TOKEN_PROGRAM,
  TOKEN_2022_PROGRAM,
  PUMP_SUPPLY_UI,
  programFromOwner,
  resolveMintTokenProgram,
  ataAddress,
  accountKeysFromTransaction,
  solSpentFromMeta,
  tokenChangeFromMeta,
  noTokensMessage,
  readOwnerTokenBalance,
  readMintTokenBalances,
  readMintSupply
};
