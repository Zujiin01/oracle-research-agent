const axios = require('axios');
const { ethers } = require('ethers');
const { encode: msgpackEncode } = require('@msgpack/msgpack');

const HL_API = 'https://api.hyperliquid.xyz';

// ── Wallet ──────────────────────────────────────────────────────────────

let wallet;

function getWallet() {
  if (!wallet) {
    const privKey = process.env.HL_PRIVATE_KEY;
    if (!privKey) throw new Error('HL_PRIVATE_KEY not set in .env');
    wallet = new ethers.Wallet(privKey);
  }
  return wallet;
}

function getAddress() {
  return getWallet().address;
}

// ── Signing (L1 Action — phantom agent scheme) ─────────────────────────

const EIP712_DOMAIN = {
  name: 'Exchange',
  version: '1',
  chainId: 1337,
  verifyingContract: '0x0000000000000000000000000000000000000000'
};

const AGENT_TYPES = {
  Agent: [
    { name: 'source', type: 'string' },
    { name: 'connectionId', type: 'bytes32' }
  ]
};

function toUint64BE(n) {
  const buf = new ArrayBuffer(8);
  const view = new DataView(buf);
  view.setBigUint64(0, BigInt(n));
  return new Uint8Array(buf);
}

function concatBytes(...arrays) {
  const total = arrays.reduce((sum, a) => sum + a.length, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const arr of arrays) {
    result.set(arr, offset);
    offset += arr.length;
  }
  return result;
}

function createActionHash(action, nonce, vaultAddress = null) {
  const actionBytes = new Uint8Array(msgpackEncode(action));
  const nonceBytes = toUint64BE(nonce);
  const vaultMarker = vaultAddress ? new Uint8Array([1]) : new Uint8Array([0]);

  const data = concatBytes(actionBytes, nonceBytes, vaultMarker);
  return ethers.keccak256(data);
}

async function signL1Action(action, nonce, vaultAddress = null) {
  const w = getWallet();
  const connectionId = createActionHash(action, nonce, vaultAddress);

  const phantomAgent = {
    source: 'a', // 'a' = mainnet, 'b' = testnet
    connectionId
  };

  const sig = await w.signTypedData(EIP712_DOMAIN, AGENT_TYPES, phantomAgent);
  const { r, s, v } = ethers.Signature.from(sig);
  return { r, s, v };
}

async function signAndSend(action) {
  const nonce = Date.now();
  const signature = await signL1Action(action, nonce);

  const payload = {
    action,
    nonce,
    signature,
    vaultAddress: null
  };

  const { data } = await axios.post(`${HL_API}/exchange`, payload, {
    headers: { 'Content-Type': 'application/json' },
    timeout: 30000
  });

  return data;
}

// ── User-signed actions (withdrawals, transfers) ────────────────────────

const USER_SIGNED_DOMAIN = {
  name: 'HyperliquidSignTransaction',
  version: '1',
  chainId: 42161,
  verifyingContract: '0x0000000000000000000000000000000000000000'
};

const USER_SIGNED_TYPES = {
  HyperliquidTransaction: [
    { name: 'action', type: 'string' },
    { name: 'nonce', type: 'uint64' }
  ]
};

async function signAndSendUserAction(action) {
  const w = getWallet();
  const nonce = Date.now();

  const value = {
    action: JSON.stringify(action),
    nonce
  };

  const sig = await w.signTypedData(USER_SIGNED_DOMAIN, USER_SIGNED_TYPES, value);
  const signature = ethers.Signature.from(sig);

  const payload = {
    action,
    nonce,
    signature,
    vaultAddress: null
  };

  const { data } = await axios.post(`${HL_API}/exchange`, payload, {
    headers: { 'Content-Type': 'application/json' },
    timeout: 30000
  });

  return data;
}

// ── Price/Size formatting ───────────────────────────────────────────────

function floatToWire(x) {
  let s = x.toFixed(8);
  if (s.includes('.')) {
    s = s.replace(/0+$/, '').replace(/\.$/, '');
  }
  return s || '0';
}

function formatPrice(price, szDecimals) {
  const maxDecimals = 6 - szDecimals; // perps
  const formatted = parseFloat(price.toPrecision(5));
  const factor = 10 ** maxDecimals;
  const rounded = Math.round(formatted * factor) / factor;
  return floatToWire(rounded);
}

function formatSize(size, szDecimals) {
  const factor = 10 ** szDecimals;
  const truncated = Math.floor(size * factor) / factor;
  return floatToWire(truncated);
}

// ── Market Data ─────────────────────────────────────────────────────────

async function getBTCPrice() {
  const { data } = await axios.post(`${HL_API}/info`, { type: 'allMids' });
  return parseFloat(data['BTC']);
}

async function getAccountState() {
  const address = getAddress();
  const { data } = await axios.post(`${HL_API}/info`, {
    type: 'clearinghouseState',
    user: address
  });
  return data;
}

async function getUserBalance() {
  const state = await getAccountState();
  let accountValue = parseFloat(state.marginSummary?.accountValue || 0);
  // Unified Account: si perps vide, utiliser le Spot USDC comme balance disponible
  if (accountValue < 1) {
    const spotUsdc = await getSpotUsdcBalance();
    if (spotUsdc > 0) accountValue = spotUsdc;
  }
  return {
    accountValue,
    totalMarginUsed: parseFloat(state.marginSummary?.totalMarginUsed || 0),
    withdrawable: parseFloat(state.withdrawable || 0)
  };
}

async function getOpenPosition() {
  const state = await getAccountState();
  const pos = state.assetPositions?.find(p => p.position?.coin === 'BTC');
  if (!pos || parseFloat(pos.position.szi) === 0) return null;

  const size = parseFloat(pos.position.szi);
  return {
    direction: size > 0 ? 'LONG' : 'SHORT',
    size_btc: Math.abs(size),
    entry_price: parseFloat(pos.position.entryPx),
    mark_price: parseFloat(pos.position.markPx || 0),
    unrealized_pnl: parseFloat(pos.position.unrealizedPnl),
    leverage: parseFloat(pos.position.leverage?.value || 0),
    liquidation_price: parseFloat(pos.position.liquidationPx || 0)
  };
}

// ── Trading ─────────────────────────────────────────────────────────────

const BTC_ASSET = 0;
const BTC_SZ_DECIMALS = 5;
const MIN_BTC_SIZE = 0.001;

async function setLeverage(leverage) {
  const action = {
    type: 'updateLeverage',
    asset: BTC_ASSET,
    isCross: true,
    leverage
  };
  return await signAndSend(action);
}

async function openPosition(direction, sizeUsd, leverage) {
  // Set leverage first
  await setLeverage(leverage);

  const price = await getBTCPrice();
  const isLong = direction === 'LONG';

  // Calculate BTC size — sizeUsd is margin, multiply by leverage for notional
  const notionalUsd = sizeUsd * leverage;
  let btcSize = notionalUsd / price;
  if (btcSize < MIN_BTC_SIZE) {
    console.log(`[HL] Size ${btcSize.toFixed(6)} below min ${MIN_BTC_SIZE}, using minimum`);
    btcSize = MIN_BTC_SIZE;
  }

  // Slippage: 0.5% for market orders (IOC)
  const slippagePrice = isLong
    ? price * 1.005
    : price * 0.995;

  const order = {
    a: BTC_ASSET,
    b: isLong,
    p: formatPrice(slippagePrice, BTC_SZ_DECIMALS),
    s: formatSize(btcSize, BTC_SZ_DECIMALS),
    r: false,
    t: { limit: { tif: 'Ioc' } }
  };

  const action = {
    type: 'order',
    orders: [order],
    grouping: 'na'
  };

  const result = await signAndSend(action);
  console.log(`[HL] Position opened: ${direction} ${formatSize(btcSize, BTC_SZ_DECIMALS)} BTC @ x${leverage}`);
  return result;
}

async function closePosition() {
  const pos = await getOpenPosition();
  if (!pos) {
    console.log('[HL] No position to close');
    return null;
  }

  const price = await getBTCPrice();
  const isLong = pos.direction === 'LONG';

  const slippagePrice = isLong
    ? price * 0.995
    : price * 1.005;

  const order = {
    a: BTC_ASSET,
    b: !isLong,
    p: formatPrice(slippagePrice, BTC_SZ_DECIMALS),
    s: formatSize(pos.size_btc, BTC_SZ_DECIMALS),
    r: true,
    t: { limit: { tif: 'Ioc' } }
  };

  const action = {
    type: 'order',
    orders: [order],
    grouping: 'na'
  };

  const result = await signAndSend(action);
  console.log(`[HL] Position closed: ${pos.direction} ${pos.size_btc} BTC`);
  return result;
}

async function closePartialPosition(direction, sizeBtc) {
  // Close a specific amount of the position (for partial TP)
  if (sizeBtc < MIN_BTC_SIZE) {
    console.log(`[HL] Partial close size ${sizeBtc.toFixed(6)} below min ${MIN_BTC_SIZE} — skipping`);
    return null;
  }

  const price = await getBTCPrice();
  const isLong = direction === 'LONG';

  const slippagePrice = isLong
    ? price * 0.995
    : price * 1.005;

  const order = {
    a: BTC_ASSET,
    b: !isLong,
    p: formatPrice(slippagePrice, BTC_SZ_DECIMALS),
    s: formatSize(sizeBtc, BTC_SZ_DECIMALS),
    r: true,
    t: { limit: { tif: 'Ioc' } }
  };

  const action = {
    type: 'order',
    orders: [order],
    grouping: 'na'
  };

  const result = await signAndSend(action);
  console.log(`[HL] Partial close: ${direction} ${formatSize(sizeBtc, BTC_SZ_DECIMALS)} BTC`);
  return result;
}

async function getSDK() {
  const { Hyperliquid } = require('hyperliquid');
  const sdk = new Hyperliquid({ privateKey: process.env.HL_PRIVATE_KEY });
  await sdk.connect();
  return sdk;
}

function cleanupSDK(sdk) {
  try { sdk.disconnect(); } catch {}
}

async function setStopLoss(direction, triggerPrice) {
  const pos = await getOpenPosition();
  if (!pos) throw new Error('No position for stop-loss');

  const isLong = direction === 'LONG';
  const slippagePrice = isLong ? triggerPrice * 0.99 : triggerPrice * 1.01;

  const sdk = await getSDK();
  try {
    const result = await sdk.exchange.placeOrder({
      coin: 'BTC-PERP',
      is_buy: !isLong,
      sz: pos.size_btc,
      limit_px: parseFloat(formatPrice(slippagePrice, BTC_SZ_DECIMALS)),
      order_type: { trigger: { triggerPx: String(triggerPrice), isMarket: true, tpsl: 'sl' } },
      reduce_only: true
    });
    console.log(`[HL] Stop-loss set at $${triggerPrice}`);
    return result;
  } finally {
    cleanupSDK(sdk);
  }
}

async function setTakeProfit(direction, triggerPrice) {
  const pos = await getOpenPosition();
  if (!pos) throw new Error('No position for take-profit');

  const isLong = direction === 'LONG';
  const slippagePrice = isLong ? triggerPrice * 0.995 : triggerPrice * 1.005;

  const sdk = await getSDK();
  try {
    const result = await sdk.exchange.placeOrder({
      coin: 'BTC-PERP',
      is_buy: !isLong,
      sz: pos.size_btc,
      limit_px: parseFloat(formatPrice(slippagePrice, BTC_SZ_DECIMALS)),
      order_type: { trigger: { triggerPx: String(triggerPrice), isMarket: true, tpsl: 'tp' } },
      reduce_only: true
    });
    console.log(`[HL] Take-profit set at $${triggerPrice}`);
    return result;
  } finally {
    cleanupSDK(sdk);
  }
}

// ── Withdraw (uses user-signed action) ──────────────────────────────────

async function withdraw(amount) {
  const action = {
    type: 'withdraw3',
    hyperliquidChain: 'Mainnet',
    signatureChainId: '0xa4b1',
    destination: getAddress(),
    amount: String(amount),
    time: Date.now()
  };
  return await signAndSendUserAction(action);
}

// Transfert interne Spot → Perps (usdClassTransfer)
async function transferSpotToPerps(amount) {
  const action = {
    type: 'usdClassTransfer',
    amount: String(parseFloat(amount).toFixed(2)),
    toPerp: true
  };
  return await signAndSend(action);
}

async function getSpotUsdcBalance() {
  const address = getAddress();
  const { data } = await axios.post(`${HL_API}/info`, { type: 'spotClearinghouseState', user: address });
  const usdc = (data?.balances || []).find(b => b.coin === 'USDC');
  return usdc ? parseFloat(usdc.total) : 0;
}

async function getOpenOrders() {
  const address = getAddress();
  const { data } = await axios.post(`${HL_API}/info`, {
    type: 'frontendOpenOrders',
    user: address
  });
  // Filter BTC orders only
  return (data || []).filter(o => o.coin === 'BTC');
}

async function verifyTriggerOrder(type) {
  // type = 'sl' or 'tp'
  const orders = await getOpenOrders();
  return orders.some(o => {
    if (!o.isTrigger) return false;
    if (type === 'sl') return o.orderType === 'Stop Market' || o.orderType === 'Stop Limit';
    if (type === 'tp') return o.orderType === 'Take Profit Market' || o.orderType === 'Take Profit Limit';
    return false;
  });
}

async function getRecentFills() {
  const address = getAddress();
  const { data } = await axios.post(`${HL_API}/info`, {
    type: 'userFillsByTime',
    user: address,
    startTime: Date.now() - 48 * 60 * 60 * 1000 // last 48h
  });
  return (data || []).filter(f => f.coin === 'BTC');
}

function getRealPnl(fills) {
  // Sum ALL close fills for BTC — positions can be split across multiple fills
  const closeFills = fills.filter(f => f.dir && f.dir.startsWith('Close'));
  const openFills = fills.filter(f => f.dir && f.dir.startsWith('Open'));

  if (closeFills.length === 0) return null;

  // Group close fills by timestamp (same trade = same time or within 5s)
  const lastCloseTime = parseInt(closeFills[closeFills.length - 1].time);
  const tradeFills = closeFills.filter(f => Math.abs(parseInt(f.time) - lastCloseTime) < 5000);

  // Sum closedPnl and fees across ALL fills of this close
  const closedPnl = tradeFills.reduce((sum, f) => sum + parseFloat(f.closedPnl || 0), 0);
  const closeFee = tradeFills.reduce((sum, f) => sum + parseFloat(f.fee || 0), 0);

  // Open fees — find the matching open fills (last batch)
  let openFee = 0;
  if (openFills.length > 0) {
    const lastOpenTime = parseInt(openFills[openFills.length - 1].time);
    const openBatch = openFills.filter(f => Math.abs(parseInt(f.time) - lastOpenTime) < 5000);
    openFee = openBatch.reduce((sum, f) => sum + parseFloat(f.fee || 0), 0);
  }

  const totalFees = openFee + closeFee;
  // closedPnl from Hyperliquid is GROSS P&L (before fees)
  // Return gross as pnlUsd, fees separate — caller decides how to use
  const closePrice = parseFloat(tradeFills[tradeFills.length - 1].px);

  return {
    closedPnl,     // gross P&L (before fees)
    openFee,
    closeFee,
    totalFees,
    netPnl: closedPnl - totalFees,  // net after all fees
    closePrice
  };
}

async function cancelTriggerOrder(orderId) {
  const sdk = await getSDK();
  try {
    const result = await sdk.exchange.cancelOrder({ coin: 'BTC-PERP', o: orderId });
    console.log(`[HL] Cancelled trigger order ${orderId}`);
    return result;
  } finally {
    cleanupSDK(sdk);
  }
}

async function cancelAllTriggerOrders() {
  const orders = await getOpenOrders();
  const triggers = orders.filter(o => o.isTrigger);
  for (const o of triggers) {
    await cancelTriggerOrder(o.oid);
  }
  return triggers.length;
}

async function updateStopLoss(direction, newTriggerPrice) {
  // Cancel existing SL, set new one
  const orders = await getOpenOrders();
  const slOrder = orders.find(o => o.isTrigger && (o.orderType === 'Stop Market' || o.orderType === 'Stop Limit'));
  if (slOrder) {
    await cancelTriggerOrder(slOrder.oid);
  }
  return await setStopLoss(direction, newTriggerPrice);
}

async function disconnect() {
  // Nothing to disconnect for REST API
}

module.exports = {
  getAddress, getBTCPrice, getAccountState, getUserBalance,
  getOpenPosition, getOpenOrders, verifyTriggerOrder,
  getRecentFills, getRealPnl,
  openPosition, closePosition, closePartialPosition,
  setStopLoss, setTakeProfit, setLeverage,
  cancelTriggerOrder, cancelAllTriggerOrders, updateStopLoss,
  withdraw, transferSpotToPerps, getSpotUsdcBalance, disconnect
};
