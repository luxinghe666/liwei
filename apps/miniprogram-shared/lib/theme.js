const config = require('../config');
const preferenceKey = `longcheng.${config.portal}.themePreference`;
const options = [
  { id: 'system', label: '跟随系统' },
  { id: 'light', label: '浅色' },
  { id: 'dark', label: '深色' }
];
const choices = options.map(option => option.id);
const palettes = {
  light: { background: '#EBECEE', ink: '#181818', navigation: '#EBECEE', navigationText: '#000000', pullDownText: 'dark', accent: '#181818' },
  dark: { background: '#151515', ink: '#F7F7F5', navigation: '#151515', navigationText: '#ffffff', pullDownText: 'light', accent: '#F4F4F2' }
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
function nativeNavigation(effective, overPhoto) {
  const palette = palettes[effective];
  // Native theme.json follows the OS. Reapply these when a manual choice is active.
  if (typeof wx.setNavigationBarColor === 'function') wx.setNavigationBarColor({ frontColor: overPhoto ? '#ffffff' : palette.navigationText, backgroundColor: overPhoto ? '#151515' : palette.navigation, animation: { duration: 0 }, fail() {} });
}
function nativeColors(palette) {
  if (typeof wx.setBackgroundColor === 'function') wx.setBackgroundColor({ backgroundColor: palette.background, backgroundColorTop: palette.background, backgroundColorBottom: palette.background, fail() {} });
  if (typeof wx.setBackgroundTextStyle === 'function') wx.setBackgroundTextStyle({ textStyle: palette.pullDownText, fail() {} });
}
function create(onChange, overPhoto = () => false) {
  let preference = savedPreference(), system = systemTheme(), disposed = false;
  function apply() {
    if (disposed) return;
    const effective = preference === 'system' ? system : preference, palette = palettes[effective];
    // Native checkbox surfaces still follow WeChat; keep their mark readable there.
    onChange({ themePreference: preference, themeIndex: choices.indexOf(preference), effectiveTheme: effective, themeBackground: palette.background, themeInk: palette.ink, themeAccent: palettes[system].accent });
    nativeNavigation(effective, overPhoto());
    nativeColors(palette);
  }
  const listener = event => {
    if (!event || !['light', 'dark'].includes(event.theme)) return;
    system = event.theme;
    apply();
  };
  if (typeof wx.onThemeChange === 'function') wx.onThemeChange(listener);
  apply();
  return {
    syncNavigation() { if (!disposed) nativeNavigation(preference === 'system' ? system : preference, overPhoto()); },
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
module.exports = { create, modalAccent, options };
