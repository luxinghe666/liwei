import quoteBrands from '../apps/miniprogram-shared/lib/quote-brands.js';

// The web server and deployment package expose only these named admin resources.
export const homeBannerFiles = ['hero-walnut-dragon.jpg', 'hero-camera.jpg', 'hero-motion.jpg', 'hero-bulk-trade.jpg'];
const shared = 'apps/miniprogram-shared';

export const adminWebAssets = new Map([
  ['/admin/', ['apps/quote-admin/index.html', 'text/html; charset=utf-8']],
  ['/admin/admin.css', ['apps/quote-admin/admin.css', 'text/css; charset=utf-8']],
  ['/admin/admin.js', ['apps/quote-admin/admin.js', 'text/javascript; charset=utf-8']],
  ['/admin/quote-brands.js', [shared + '/lib/quote-brands.js', 'text/javascript; charset=utf-8']],
  ['/admin/brand-golden-dragon.png', [shared + '/assets/brand-golden-dragon.png', 'image/png']],
  ...homeBannerFiles.map(file => ['/admin/' + file, [shared + '/assets/' + file, 'image/jpeg']]),
  ...quoteBrands.presets.map(brand => ['/admin/quote-brands/' + brand.id + '.png', [shared + brand.logoPath, 'image/png']])
]);
