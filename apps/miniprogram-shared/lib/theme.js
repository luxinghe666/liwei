const config = require('../config');
const preferenceKey = `longcheng.${config.portal}.themePreference`;
const choices = ['system', 'light', 'dark'];
const palettes = {
  light: { background: '#F7F4EE', ink: '#2A1F1B', navigation: '#B92A22', navigationText: '#ffffff', pullDownText: 'dark', accent: '#B92A22' },
  dark: { background: '#141211', ink: '#F6EEE6', navigation: '#211D1B', navigationText: '#ffffff', pullDownText: 'light', accent: '#FAC03D' }
};

function systemTheme() {
  try {
    const info = typeof wx.getAppBaseInfo === 'function' ? wx.getAppBaseInfo() : typeof wx.getSystemInfoSync === 'function' ? wx.getSystemInfoSync() : {};
    return info.theme === 'dark' ? 'dark' : 'light';
  } catch (_) { return 'light'; }
}
function savedPreference() {
  const value = wx.getStorageSync(preferenceKey);
  if (choices.includes(value)) return value;
  wx.setStorageSync(preferenceKey, 'system');
  return 'system';
}
function nativeColors(effective) {
  const palette = palettes[effective];
  // Native theme.json follows the OS. Reapply these when a manual choice is active.
  if (typeof wx.setNavigationBarColor === 'function') wx.setNavigationBarColor({ frontColor: palette.navigationText, backgroundColor: palette.navigation, animation: { duration: 0 }, fail() {} });
  if (typeof wx.setBackgroundColor === 'function') wx.setBackgroundColor({ backgroundColor: palette.background, backgroundColorTop: palette.background, backgroundColorBottom: palette.background, fail() {} });
  if (typeof wx.setBackgroundTextStyle === 'function') wx.setBackgroundTextStyle({ textStyle: palette.pullDownText, fail() {} });
}
function create(onChange) {
  let preference = savedPreference(), system = systemTheme(), disposed = false;
  function apply() {
    if (disposed) return;
    const effective = preference === 'system' ? system : preference, palette = palettes[effective];
    // Native checkbox surfaces still follow WeChat; keep their mark readable there.
    onChange({ themePreference: preference, effectiveTheme: effective, themeBackground: palette.background, themeInk: palette.ink, themeAccent: palettes[system].accent });
    nativeColors(effective);
  }
  const listener = event => {
    if (!event || !['light', 'dark'].includes(event.theme)) return;
    system = event.theme;
    apply();
  };
  if (typeof wx.onThemeChange === 'function') wx.onThemeChange(listener);
  apply();
  return {
    select(value) {
      if (disposed || !choices.includes(value)) return;
      preference = value;
      wx.setStorageSync(preferenceKey, preference);
      // Read fresh system state when returning to system mode, even after hiding.
      if (preference === 'system') system = systemTheme();
      apply();
    },
    syncSystem() { if (!disposed) { system = systemTheme(); apply(); } },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (typeof wx.offThemeChange === 'function') wx.offThemeChange(listener);
    }
  };
}
// showModal remains a native WeChat surface; its text accent follows the native theme.
function modalAccent() { return palettes[systemTheme()].accent; }
module.exports = { create, modalAccent };
