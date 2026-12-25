import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  StyleSheet, View, StatusBar, Text, TouchableOpacity,
  ActivityIndicator, Platform, AppState, Dimensions, Alert, Share, Linking,
} from 'react-native';
import { WebView } from 'react-native-webview';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Notifications from 'expo-notifications';
import * as ScreenOrientation from 'expo-screen-orientation';
import appJson from './app.json';
import LhCloud from './modules/lh-cloud';
import { GAME_HTML } from './gameHtml';
import { GAME_HTML_TABLET } from './gameHtmlTablet';

// Tablet/large-screen detection. Same threshold Android itself uses for the
// sw600dp resource qualifier, so this lines up with how the OS already
// classifies "tablet" for this device. Computed once from the screen's
// shortest side (not the current window, which changes with rotation) so a
// phone rotated to landscape never gets misclassified as a tablet.
const { width: LH_SCR_W, height: LH_SCR_H } = Dimensions.get('screen');
const LH_IS_TABLET = Math.min(LH_SCR_W, LH_SCR_H) >= 600;

// Single source of truth for the version the game shows: app.json, the same
// file EAS/Codemagic reads when it builds. Bump app.json and the label follows.
const LH_VERSION_LABEL =
  String(appJson?.expo?.version || '') +
  ' (' + String(appJson?.expo?.android?.versionCode || '') + ')';

// app.json's native orientation lock had to become "default" (unlocked) so a
// tablet can be forced into landscape here - a single manifest-level setting
// can't be "portrait for phone, landscape for tablet" on its own. This is the
// ONLY place orientation gets locked now, and it runs before anything else on
// mount so phones still land in portrait exactly like before (same lock, just
// requested from JS instead of the manifest) and tablets land in landscape.
async function lockOrientationForDevice() {
  try {
    await ScreenOrientation.lockAsync(
      LH_IS_TABLET
        ? ScreenOrientation.OrientationLock.LANDSCAPE
        : ScreenOrientation.OrientationLock.PORTRAIT_UP
    );
  } catch (e) { /* best-effort - worst case the device rotates freely */ }
}

// --- Ads + IAP SDKs. Loaded defensively so a web/dev context without the native
// modules (or a build where they failed to link) never crashes the app. ---
let AdMob = null, Purchases = null;
try { AdMob = require('react-native-google-mobile-ads'); } catch (e) { AdMob = null; }
try { Purchases = require('react-native-purchases').default; } catch (e) { Purchases = null; }
let StoreReview = null;
try { StoreReview = require('expo-store-review'); } catch (e) { StoreReview = null; }

const AGE_KEY = 'lh_age_ok_v1';
// Transaction ids we have already handed to the game. Prevents a relaunch from
// granting the same pre-registration reward twice.
const GRANTED_TX_KEY = 'lh_granted_tx_v1';
// Keep checking for a day after install: a pre-registration reward arrives on a
// brand-new install and can take a while to show up.
const FIRST_RUN_WATCH_MS = 24 * 60 * 60 * 1000;
const FIRST_RUN_KEY = 'lh_first_run_v1';
async function getFirstRun() {
  try {
    let v = parseInt(await AsyncStorage.getItem(FIRST_RUN_KEY), 10) || 0;
    if (!v) { v = Date.now(); await AsyncStorage.setItem(FIRST_RUN_KEY, String(v)); }
    return v;
  } catch (e) { return 0; }
}

// Own promo codes (Cloudflare Worker + D1). The game sends the typed code; we add a stable anonymous install id.
const CODES_URL = 'https://lh-codes.anthony-tennenbaum.workers.dev/redeem';
const INSTALL_ID_KEY = 'lh_install_id_v1';
async function getInstallId() {
  try {
    let v = await AsyncStorage.getItem(INSTALL_ID_KEY);
    if (!v) {
      v = 'i' + Date.now().toString(36) + Math.random().toString(36).slice(2, 12) + Math.random().toString(36).slice(2, 8);
      await AsyncStorage.setItem(INSTALL_ID_KEY, v);
    }
    return v;
  } catch (e) { return 'tmp' + Math.random().toString(36).slice(2, 14); }
}
// Device id for promo codes. The per-install id above is new after every reinstall or "clear data", which let one
// player redeem a shared code again. The Android ID stays the same on a device across reinstalls and data clears (it only
// changes on a factory reset), so the server sees the same player. It is sent hashed, never raw. If it is unavailable
// (iOS, or the module is missing) we fall back to the per-install id.
let LhApplication = null;
try { LhApplication = require('expo-application'); } catch (e) { LhApplication = null; }
function lhHash53(str, seed) {
  let h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}
function getDeviceCodeId() {
  try {
    if (Platform.OS === 'android' && LhApplication && typeof LhApplication.getAndroidId === 'function') {
      const a = LhApplication.getAndroidId();
      if (typeof a === 'string' && a.length >= 8) {
        const k = 'lh-codes:' + a;
        return 'd' + lhHash53(k, 11) + lhHash53(k, 29) + lhHash53(k, 47);
      }
    }
  } catch (e) { /* fall through to the install id */ }
  return null;
}
async function redeemOwnCode(code) {
  let res = { ok: false, err: 'network' };
  try {
    const id = getDeviceCodeId() || (await getInstallId());
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctl ? setTimeout(() => ctl.abort(), 15000) : null;
    const r = await fetch(CODES_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: String(code || '').slice(0, 60), id }),
      signal: ctl ? ctl.signal : undefined,
    });
    if (timer) clearTimeout(timer);
    const j = await r.json();
    if (j && typeof j === 'object') res = j;
  } catch (e) { res = { ok: false, err: 'network' }; }
  return res;
}
// RevenueCat public SDK key (Android). Public/publishable by design - it ships in
// the client binary. Project "Loot Hollow", app "Loot Hollow (Play Store)".
const RC_ANDROID_KEY = 'goog_HruBjSADPBeuocKnIurdWmMibrR';
// RevenueCat public SDK key (iOS, app "Loot Hollow (App Store)"). Starts with appl_.
// While it still contains PLACEHOLDER, iOS runs with purchases OFF (the Codemagic
// iOS workflow refuses to build with the placeholder, so it can never ship).
const RC_IOS_KEY = 'appl_QIVfOuRxHxYlaeqPoJtoGqReFDt';
const RC_KEY = Platform.OS === 'ios' ? RC_IOS_KEY : RC_ANDROID_KEY;
const STORE_NAME = Platform.OS === 'ios' ? 'the App Store' : 'Google Play';

// AdMob rewarded ad unit - real unit "Free Spins Rewarded" on publisher
// pub-4697898246674003. Set LH_USE_TEST_ADS=true to fall back to Google's test
// ad while developing, so you never click a live ad on your own account.
const LH_USE_TEST_ADS = false;
// iOS rewarded unit (AdMob app "Loot Hollow (iOS)"). Empty = Google test ad on iOS.
const IOS_REWARDED_UNIT = 'ca-app-pub-4697898246674003/1553924623';
const ANDROID_REWARDED_UNIT = 'ca-app-pub-4697898246674003/5116879667';
const REWARDED_UNIT_ID =
  (LH_USE_TEST_ADS || (Platform.OS === 'ios' && !IOS_REWARDED_UNIT)) && AdMob && AdMob.TestIds
    ? AdMob.TestIds.REWARDED
    : (Platform.OS === 'ios' ? IOS_REWARDED_UNIT : ANDROID_REWARDED_UNIT);

// Product IDs — must match Play Console + RevenueCat exactly (see MONETIZATION-PLAN.md).
const PRODUCT_IDS = [
  'spins_small', 'spins_medium', 'spins_large', 'spins_mega',
  'gems_small', 'gems_medium', 'gems_large', 'gems_mega',
  'bank_break',
];

// Show a banner if a scheduled notification fires while the app is open.
Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: false,
    shouldSetBadge: false,
  }),
});

// Local daily reminder — no push server / APNs certificate needed.
async function scheduleDailyReminder() {
  try {
    let { status } = await Notifications.getPermissionsAsync();
    if (status !== 'granted') {
      status = (await Notifications.requestPermissionsAsync()).status;
    }
    if (status !== 'granted') return;
    // Keep the daily reminder but do not clobber the one-off spinsFull notif.
    await Notifications.cancelScheduledNotificationAsync('dailyReminder').catch(() => {});
    await Notifications.scheduleNotificationAsync({
      identifier: 'dailyReminder',
      content: {
        title: 'Loot Hollow',
        body: 'Your free spins are ready! Come collect your coins and gems. 🪙',
      },
      trigger: {
        type: Notifications.SchedulableTriggerInputTypes.DAILY,
        hour: 19,
        minute: 0,
      },
    });
  } catch (e) { /* notifications are best-effort */ }
}

// Schedule a one-off "your spins are full" nudge. The game reports minutes-to-full
// when the app is backgrounded; we (re)schedule a single local notification.
async function scheduleSpinsFull(mins) {
  try {
    const perm = await Notifications.getPermissionsAsync();
    if (perm.status !== 'granted') return;
    await Notifications.cancelScheduledNotificationAsync('spinsFull').catch(() => {});
    if (!mins || mins < 1) return;
    await Notifications.scheduleNotificationAsync({
      identifier: 'spinsFull',
      content: { title: 'Loot Hollow', body: 'Your spins are full — time to play! 🎰' },
      trigger: {
        type: Notifications.SchedulableTriggerInputTypes.TIME_INTERVAL,
        seconds: Math.max(60, Math.round(mins * 60)),
      },
    });
  } catch (e) { /* best-effort */ }
}

// One-time SDK init. Safe to call when the modules are missing (web/dev).
let _sdkInit = false;
let _rcConfigured = false;
// Idempotent and synchronous. RevenueCat used to be configured only AFTER the
// slow AdMob init finished, so on a cold start the WebView's onLoadEnd could
// run grantOwnedEntitlements() first: getCustomerInfo() threw 'not configured',
// the catch swallowed it, and a redeemed promo code was never handed to the
// game. Every caller that needs Purchases now calls this first.
function configurePurchases() {
  if (_rcConfigured) return true;
  try {
    if (Purchases && RC_KEY.indexOf('PLACEHOLDER') === -1) {
      Purchases.configure({ apiKey: RC_KEY });
      _rcConfigured = true;
    }
  } catch (e) { /* iap best-effort */ }
  return _rcConfigured;
}

async function initSdks() {
  if (_sdkInit) return;
  _sdkInit = true;
  configurePurchases();
  try {
    if (AdMob && AdMob.default && typeof AdMob.default === 'function') {
      await AdMob.default().initialize();
    }
  } catch (e) { /* ads best-effort */ }
}

// --- Owned-entitlement grant ------------------------------------------------
//
// Some purchases never pass through buyProduct(): a Google Play
// pre-registration reward, a purchase that
// completed while the app was being killed, or a reinstall. All of them land
// on the account as an owned transaction that the app has to find for itself.
//
// Play states that a pre-registration reward MUST be delivered, so this is not
// optional polish - a silent miss here is an app-removal risk.
//
// Dedupe is by TRANSACTION id, not product id: the same product can be bought
// or granted more than once and each occurrence is owed to the player.
//
// NOTE ON THE ONE TRADE-OFF HERE: RevenueCat keeps non-subscription
// transactions forever, including consumables the app already consumed. We do
// NOT seed a 'baseline' of pre-existing transactions on first run, because a
// pre-registration player's FIRST run is exactly when their reward arrives -
// baselining would swallow the one grant we are required to deliver. The cost
// is that a player who already owned consumables before this build shipped can
// be re-granted them once. With production not yet launched that population is
// the closed-test group only, so the compliance risk is the one worth avoiding.
async function loadGrantedTx() {
  try {
    const raw = await AsyncStorage.getItem(GRANTED_TX_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr : [];
  } catch (e) { return []; }
}

async function saveGrantedTx(list) {
  try {
    const trimmed = list.slice(-200);
    await AsyncStorage.setItem(GRANTED_TX_KEY, JSON.stringify(trimmed));
  } catch (e) { /* best-effort */ }
}

// RevenueCat has renamed these fields across major versions; accept any shape
// rather than assuming one.
function txProductId(t) {
  return (t && (t.productIdentifier || t.productId || t.product_id)) || null;
}
function txId(t) {
  if (!t) return null;
  return (
    t.transactionIdentifier ||
    t.storeTransactionId ||
    t.revenueCatId ||
    t.transactionId ||
    t.id ||
    null
  );
}

export default function App() {
  // loading | gate | blocked | game
  const [screen, setScreen] = useState('loading');
  const webRef = useRef(null);
  // Bumping this remounts the WebView (a clean reload). The page can't use location.reload(): its source is an HTML string with a fake baseUrl, so a reload tries to fetch that host and shows ERR_NAME_NOT_RESOLVED.
  const [wvKey, setWvKey] = useState(0);
  // True while a store purchase sheet is open. The app returning to the foreground
  // when the sheet closes must not run the owned-purchase sweep until buyProduct
  // has recorded its own transaction, or the same purchase is granted twice.
  const buyingRef = useRef(false);
  // True while a grantOwnedEntitlements() sweep is running, so a foreground
  // event during a retry cannot start a second sweep and double-grant.
  const grantingRef = useRef(false);
  const pendingLongRef = useRef(false);
  const grantFnRef = useRef(null);

  // Push a snippet of JS into the game (used for native->web callbacks).
  const inject = useCallback((js) => {
    try { webRef.current && webRef.current.injectJavaScript(js + ';true;'); } catch (e) {}
  }, []);

  // Show a rewarded ad; on earned reward tell the game to grant spins.
  const showRewarded = useCallback(() => {
    if (!AdMob || !AdMob.RewardedAd) {
      inject('window.LH_onAdReward && window.LH_onAdReward(0)');
      return;
    }
    try {
      const { RewardedAd, RewardedAdEventType, AdEventType } = AdMob;
      const ad = RewardedAd.createForAdRequest(REWARDED_UNIT_ID, {
        requestNonPersonalizedAdsOnly: true,
      });
      let earned = false;
      const unsubLoaded = ad.addAdEventListener(RewardedAdEventType.LOADED, () => {
        try { ad.show(); } catch (e) {
          inject('window.LH_onAdReward && window.LH_onAdReward(0)');
        }
      });
      const unsubEarned = ad.addAdEventListener(RewardedAdEventType.EARNED_REWARD, () => {
        earned = true;
      });
      const unsubClosed = ad.addAdEventListener(AdEventType.CLOSED, () => {
        inject('window.LH_onAdReward && window.LH_onAdReward(' + (earned ? 1 : 0) + ')');
        unsubLoaded(); unsubEarned(); unsubClosed();
      });
      const unsubErr = ad.addAdEventListener(AdEventType.ERROR, () => {
        inject('window.LH_onAdReward && window.LH_onAdReward(0)');
        try { unsubLoaded(); unsubEarned(); unsubClosed(); unsubErr(); } catch (e) {}
      });
      ad.load();
    } catch (e) {
      inject('window.LH_onAdReward && window.LH_onAdReward(0)');
    }
  }, [inject]);

  // Run a purchase for a product id via RevenueCat; report ok/fail back to the game.
  const buyProduct = useCallback(async (productId) => {
    const fail = () => inject("window.LH_onPurchase && window.LH_onPurchase('" + productId + "',false)");
    const ok = () => inject("window.LH_onPurchase && window.LH_onPurchase('" + productId + "',true)");
    if (!Purchases || !configurePurchases() || PRODUCT_IDS.indexOf(productId) === -1) { fail(); return; }
    try {
      // NON_SUBSCRIPTION is required. getProducts() defaults to SUBSCRIPTION,
      // and every Loot Hollow product is a one-time consumable, so without it
      // Play returns an empty list, no product is found, and fail() fires
      // before the Google Play purchase sheet ever opens - for every player,
      // tester or not.
      const products = await Purchases.getProducts(
        PRODUCT_IDS,
        Purchases.PRODUCT_CATEGORY.NON_SUBSCRIPTION
      );
      const p = (products || []).find((x) => x.identifier === productId);
      if (!p) {
        fail();
        Alert.alert(
          'Store unavailable',
          'This item could not be loaded from ' + STORE_NAME + ' (' + productId + '). Please try again later.'
        );
        return;
      }
      buyingRef.current = true;
      const res = await Purchases.purchaseStoreProduct(p);
      // This purchase is delivered right here, so record its transaction as
      // granted. Otherwise grantOwnedEntitlements() finds it in the customer's
      // transaction list on the next foreground and grants it a second time.
      try {
        const granted = await loadGrantedTx();
        const seen = {};
        granted.forEach((k) => { seen[k] = true; });
        const list = (res && res.customerInfo && res.customerInfo.nonSubscriptionTransactions) || [];
        let best = null;
        for (let i = 0; i < list.length; i++) {
          if (txProductId(list[i]) !== productId) continue;
          const id = txId(list[i]);
          if (!id || seen[id]) continue;
          if (!best || String(list[i].purchaseDate || '') >= String(best.purchaseDate || '')) best = list[i];
        }
        const recId = (best && txId(best)) || txId(res && res.transaction);
        if (recId && !seen[recId]) { granted.push(recId); await saveGrantedTx(granted); }
      } catch (e2) { /* best-effort */ }
      buyingRef.current = false;
      ok();
    } catch (e) {
      buyingRef.current = false;
      // Google says the player already owns this item (code 6) - typically a
      // promo-code redemption that RevenueCat has not picked up yet. Do not
      // call that a failed purchase: re-check what is owned (long mode) so the
      // item is delivered and RevenueCat records/consumes it.
      if (e && !e.userCancelled && String(e.code) === '6' && grantFnRef.current) {
        grantFnRef.current(true);
        return;
      }
      fail();
      // A player backing out of the Play sheet is not an error - the game's own
      // 'Purchase canceled' popup covers it. Anything else used to be swallowed
      // silently, which is why this bug was invisible; surface the store's
      // code so a tester report says what actually went wrong.
      if (!(e && e.userCancelled)) {
        Alert.alert(
          'Purchase failed',
          STORE_NAME.charAt(0).toUpperCase() + STORE_NAME.slice(1) + ' could not complete this purchase' +
            (e && e.code ? ' (code ' + e.code + ')' : '') +
            '. You have not been charged.'
        );
      }
    }
  }, [inject]);

  // Hand the game any owned purchase it has not been told about yet.
  // Runs when the WebView finishes loading and again whenever the app returns
  // to the foreground - a player can redeem a promo code in the Play Store
  // while we are backgrounded, so coming back is exactly when to re-check.
  // One pass. Returns 'granted' (handed >=1 purchase to the game), 'empty'
  // (RevenueCat answered but there was nothing new) or 'error' (not ready /
  // offline - worth retrying).
  const sweepOwned = useCallback(async (mode, d) => {
    d = d || {};
    const errText = (e) => String((e && (e.message || e.code || e.userInfo && e.userInfo.readableErrorCode)) || e).slice(0, 140);
    try {
      // Pull anything the store knows about but RevenueCat has not seen yet.
      // 'restore' re-queries every purchase the store still reports as owned
      // (a promo-code item is exactly that: owned, never consumed), which is
      // the stronger of the two calls.
      try {
        if (mode === 'restore' && Purchases.restorePurchases) {
          const ci = await Purchases.restorePurchases();
          d.restoreTx = ((ci && ci.nonSubscriptionTransactions) || []).length;
        } else {
          await Purchases.syncPurchases();
        }
      } catch (e) { d.syncErr = errText(e); }
      try { if (Purchases.invalidateCustomerInfoCache) await Purchases.invalidateCustomerInfoCache(); } catch (e) {}
      try { d.uid = String(await Purchases.getAppUserID()); } catch (e) {}
      const info = await Purchases.getCustomerInfo();
      const txs = (info && info.nonSubscriptionTransactions) || [];
      d.txCount = txs.length;
      d.txProducts = txs.map(txProductId).join(',');
      if (!txs.length) return 'empty';
      const granted = await loadGrantedTx();
      const seen = {};
      granted.forEach((k) => { seen[k] = true; });
      let changed = false;
      let already = 0;
      for (let i = 0; i < txs.length; i++) {
        const pid = txProductId(txs[i]);
        const id = txId(txs[i]);
        if (!pid || !id) continue;
        if (PRODUCT_IDS.indexOf(pid) === -1) continue;
        if (seen[id]) { already++; continue; }
        seen[id] = true;
        granted.push(id);
        changed = true;
        // The game defines LH_onPurchase in its main script, which may not have
        // run yet on a cold start - retry for up to 10s rather than dropping it.
        inject(
          '(function(){var n=0;function go(){' +
          'if(window.LH_onPurchase){window.LH_onPurchase(' +
          "'" + pid + "'" + ',true,true);return;}' +
          'if(++n<40)setTimeout(go,250);}go();})()'
        );
      }
      d.alreadyGranted = already;
      if (changed) { await saveGrantedTx(granted); return 'granted'; }
      return 'empty';
    } catch (e) { d.infoErr = errText(e); return 'error'; }
  }, [inject]);

  // grantOwnedEntitlements(true) = long mode (about a minute of retries), used
  // after a promo redeem / an 'already owned' answer. Any other argument (e.g.
  // the WebView onLoadEnd event) = the normal short check.
  const grantOwnedEntitlements = useCallback(async (longMode) => {
    const long = longMode === true;
    if (!Purchases || buyingRef.current) return;
    if (grantingRef.current) { if (long) pendingLongRef.current = true; return; }
    if (!configurePurchases()) return;
    grantingRef.current = true;
    const log = [];
    let done = false;
    try {
      // A freshly redeemed promo code can take a few seconds to show up in the
      // store's purchase list, and the first call after a cold start can fail
      // while the network/billing client comes up, so try a few times. The
      // first pass uses syncPurchases, later passes restorePurchases.
      const waits = long ? [0, 3000, 5000, 7000, 10000, 15000, 20000] : [0, 4000, 12000];
      const modes = waits.map((w, i) => (i === 0 ? 'sync' : 'restore'));
      for (let i = 0; i < waits.length; i++) {
        if (waits[i]) await new Promise((r) => setTimeout(r, waits[i]));
        if (buyingRef.current) { done = true; return; }
        const d = { n: i + 1, mode: modes[i] };
        const res = await sweepOwned(modes[i], d);
        d.res = res;
        log.push(d);
        if (res === 'granted') {
          done = true;
          return;
        }
      }
    } catch (e) { /* best-effort - never block the game on this */ }
    finally {
      grantingRef.current = false;
      if (pendingLongRef.current && !done) {
        pendingLongRef.current = false;
        setTimeout(() => { grantFnRef.current && grantFnRef.current(true); }, 300);
        return;
      }
      pendingLongRef.current = false;
    }
  }, [sweepOwned]);
  grantFnRef.current = grantOwnedEntitlements;

  // Re-check owned purchases each time the app comes back to the foreground.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (st) => {
      if (st === 'active') {
        getFirstRun().then((first) => {
          grantOwnedEntitlements(first > 0 && Date.now() - first < FIRST_RUN_WATCH_MS);
        });
      }
    });
    return () => { try { sub && sub.remove(); } catch (e) {} };
  }, [grantOwnedEntitlements]);

  // ---- Cloud save (Google Play Games saved games, Android only) ----
  // The game owns the rules (which save has more progress wins); native only reads/writes the one snapshot.
  const cloudReply = useCallback((o) => {
    inject('window.__lhCloud&&window.__lhCloud(' + JSON.stringify(o) + ')');
  }, [inject]);

  const cloudPull = useCallback(async () => {
    if (!LhCloud) return;
    try {
      const r = await LhCloud.load();
      if (!r || r.signed === false) cloudReply({ k: 'error', signed: false });
      else cloudReply({ k: 'found', data: r.data || null });
    } catch (e) {
      cloudReply({ k: 'error' });
    }
  }, [cloudReply]);

  const cloudPush = useCallback(async (data) => {
    if (!LhCloud) return;
    try {
      await LhCloud.save(data);
      cloudReply({ k: 'saved' });
    } catch (e) {
      cloudReply({ k: 'error' });
    }
  }, [cloudReply]);

  const cloudSignIn = useCallback(async () => {
    if (!LhCloud) return;
    try {
      const ok = await LhCloud.signIn();
      if (ok) cloudPull();
    } catch (e) { /* the game shows its own message */ }
  }, [cloudPull]);

  // Messages posted by the game (window.ReactNativeWebView.postMessage).
  const onWebMessage = useCallback((event) => {
    try {
      const d = JSON.parse(event.nativeEvent.data);
      if (!d || !d.t) return;
      if (d.t === 'notif' && typeof d.spinsFullMin === 'number') {
        scheduleSpinsFull(d.spinsFullMin);
      } else if (d.t === 'ad') {
        showRewarded();
      } else if (d.t === 'buy' && typeof d.productId === 'string') {
        buyProduct(d.productId);
      } else if (d.t === 'code' && typeof d.code === 'string') {
        redeemOwnCode(d.code).then((res) => {
          inject('window.__lhCode&&window.__lhCode(' + JSON.stringify(res) + ')');
        });
      } else if (d.t === 'share' && typeof d.text === 'string') {
        Share.share({ message: d.text.slice(0, 500) }).catch(() => {});
      } else if (d.t === 'link' && typeof d.url === 'string') {
        // Only our own community links may be opened from the game.
        if (/^https:\/\/(discord\.gg|discord\.com)\//i.test(d.url)) Linking.openURL(d.url).catch(() => {});
      } else if (d.t === 'cloud_pull') {
        cloudPull();
      } else if (d.t === 'cloud_push' && typeof d.data === 'string') {
        cloudPush(d.data);
      } else if (d.t === 'cloud_signin') {
        cloudSignIn();
      } else if (d.t === 'review') {
        // Asked once by the game after the player finishes their second village.
        try {
          if (StoreReview && StoreReview.requestReview) {
            StoreReview.isAvailableAsync().then((ok) => { if (ok) StoreReview.requestReview().catch(() => {}); }).catch(() => {});
          }
        } catch (e) { /* never block the game */ }
      } else if (d.t === 'reload') {
        setWvKey((k) => k + 1);
      }
    } catch (e) { /* ignore malformed messages */ }
  }, [showRewarded, buyProduct, cloudPull, cloudPush, cloudSignIn]);

  useEffect(() => {
    (async () => {
      lockOrientationForDevice();
      initSdks();
      // Apple requires an age gate for simulated-gambling apps. Android keeps
      // its existing 13+ rating flow, so we only gate on iOS.
      if (Platform.OS !== 'ios') {
        setScreen('game');
        scheduleDailyReminder();
        return;
      }
      try {
        const ok = await AsyncStorage.getItem(AGE_KEY);
        if (ok === '1') {
          setScreen('game');
          scheduleDailyReminder();
        } else {
          setScreen('gate');
        }
      } catch (e) {
        setScreen('gate');
      }
    })();
  }, []);

  const confirmAge = useCallback(async () => {
    try { await AsyncStorage.setItem(AGE_KEY, '1'); } catch (e) {}
    setScreen('game');
    scheduleDailyReminder();
  }, []);

  if (screen === 'loading') {
    return (
      <View style={styles.center}>
        <StatusBar barStyle="light-content" backgroundColor="#150a26" />
        <ActivityIndicator color="#f5c542" size="large" />
      </View>
    );
  }

  if (screen === 'gate') {
    return (
      <View style={styles.center}>
        <StatusBar barStyle="light-content" backgroundColor="#150a26" />
        <Text style={styles.title}>Before you play</Text>
        <Text style={styles.body}>
          Loot Hollow features simulated gambling — slot-machine style play using
          virtual coins only. There is no real-money wagering and no real prizes.
          {'\n\n'}You must be 18 or older to play.
        </Text>
        <TouchableOpacity style={styles.btnPrimary} onPress={confirmAge} activeOpacity={0.85}>
          <Text style={styles.btnPrimaryText}>I am 18 or older</Text>
        </TouchableOpacity>
        <TouchableOpacity style={styles.btnSecondary} onPress={() => setScreen('blocked')} activeOpacity={0.85}>
          <Text style={styles.btnSecondaryText}>I am under 18</Text>
        </TouchableOpacity>
      </View>
    );
  }

  if (screen === 'blocked') {
    return (
      <View style={styles.center}>
        <StatusBar barStyle="light-content" backgroundColor="#150a26" />
        <Text style={styles.title}>Sorry!</Text>
        <Text style={styles.body}>
          You must be 18 or older to play Loot Hollow. Come back when you're old enough!
        </Text>
      </View>
    );
  }

  // Tell the game the native money bridge is present so it routes buys/ads to us
  // (web build lacks this and keeps its demo fallback).
  // Version label comes straight out of app.json so the in-game "v1.0.3 (38)"
  // can never drift from what the store is actually serving. The game keeps a
  // baked fallback for the web build and exposes lhSetVersion() because this
  // script is injected after the page has already parsed.
  const nativeFlags =
    "window.LH_NATIVE=true;" +
    "window.LH_APP_VERSION='" + LH_VERSION_LABEL + "';" +
    "if(window.lhSetVersion)window.lhSetVersion(window.LH_APP_VERSION);" +
    (Purchases && RC_KEY.indexOf('PLACEHOLDER') === -1 ? "window.LH_PAY=true;" : "") +
    (AdMob && AdMob.RewardedAd ? "window.LH_ADS=true;" : "") +
    (Platform.OS === 'android' ? "window.LH_CODES=true;" : "") +
    (Platform.OS === 'android' && LhCloud ? "window.LH_CLOUD=true;if(window.lhCloudInit)window.lhCloudInit();" : "") +
    // iOS only: the bundled shop copy says Google Play; Apple review needs the App Store wording.
    (Platform.OS === 'ios' ? "window.LH_STORE_URL='https://apps.apple.com/app/id6786716882';window.LH_STORE_NAME='the App Store';try{var _l=document.querySelector('#shopModal .lead');if(_l)_l.textContent='Real-money purchases, processed securely through the App Store.';}catch(e){}" : "");

  return (
    <View style={styles.root}>
      <StatusBar barStyle="light-content" backgroundColor="#150a26" />
      <WebView
        key={wvKey}
        ref={webRef}
        style={styles.web}
        source={{ html: LH_IS_TABLET ? GAME_HTML_TABLET : GAME_HTML, baseUrl: 'https://loothollow.local/' }}
        originWhitelist={['*']}
        javaScriptEnabled
        domStorageEnabled
        allowFileAccess
        onMessage={onWebMessage}
        onLoadEnd={() => { getFirstRun().then((first) => grantOwnedEntitlements(first > 0 && Date.now() - first < FIRST_RUN_WATCH_MS)); }}
        scrollEnabled={false}
        overScrollMode="never"
        bounces={false} allowsInlineMediaPlayback
        containerStyle={styles.web}
        androidLayerType="hardware"
        injectedJavaScript={`(function(){${Platform.OS === 'android' ? "try{document.documentElement.style.setProperty('--sbtop',(" + (StatusBar.currentHeight || 0) + ")+'px');}catch(e){}" : ''}try{${nativeFlags}${Platform.OS === 'ios' ? "window.LH_BOOT_VILLAGE=true;" : ''}}catch(e){}})();true;`}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#150a26' },
  web: { flex: 1, backgroundColor: '#150a26' },
  center: {
    flex: 1,
    backgroundColor: '#150a26',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 32,
  },
  title: {
    color: '#f5c542',
    fontSize: 28,
    fontWeight: '800',
    marginBottom: 18,
    textAlign: 'center',
  },
  body: {
    color: '#e8e0f5',
    fontSize: 16,
    lineHeight: 24,
    textAlign: 'center',
    marginBottom: 32,
  },
  btnPrimary: {
    backgroundColor: '#f5c542',
    paddingVertical: 16,
    paddingHorizontal: 40,
    borderRadius: 14,
    marginBottom: 16,
    minWidth: 240,
    alignItems: 'center',
  },
  btnPrimaryText: { color: '#150a26', fontSize: 18, fontWeight: '800' },
  btnSecondary: {
    paddingVertical: 12,
    paddingHorizontal: 24,
  },
  btnSecondaryText: {
    color: '#9a8fb5',
    fontSize: 15,
    fontWeight: '600',
    textDecorationLine: 'underline',
  },
});
