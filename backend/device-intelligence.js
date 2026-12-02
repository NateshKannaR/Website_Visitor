import { UAParser } from 'ua-parser-js';
import { z } from 'zod';

const version = z.string().regex(/^\d{1,6}(?:\.\d{1,6}){0,4}$/);
const dimension = z.number().int().positive().max(32768);
const dimensions = z.object({ width: dimension, height: dimension });

export const deviceInput = z.object({
  mobile: z.boolean().optional(),
  platform: z.enum(['Android', 'iOS', 'Windows', 'Linux', 'macOS', 'Chrome OS']).optional(),
  platformVersion: version.optional(),
  model: z.string().max(80).optional(),
  brands: z.array(z.object({ brand: z.string().max(40), version })).max(12).optional(),
  screen: dimensions.optional(),
  viewport: dimensions.optional(),
}).optional();

const names = new Map([
  ['SM-S921B', 'Galaxy S24'],
  ['SM-S926B', 'Galaxy S24+'],
  ['SM-S928B', 'Galaxy S24 Ultra'],
  ['SM-S911B', 'Galaxy S23'],
  ['SM-S918B', 'Galaxy S23 Ultra'],
  ['SM-X810', 'Galaxy Tab S9+'],
  ['SM-X910', 'Galaxy Tab S9 Ultra'],
  ['IPHONE15,2', 'iPhone 14 Pro'],
  ['IPHONE15,3', 'iPhone 14 Pro Max'],
]);
const chromiumBrands = [
  ['Microsoft Edge', 'Edge'], ['Opera', 'Opera'], ['Google Chrome', 'Chrome'], ['Chromium', 'Chromium'],
];
const chromiumBrowsers = new Set(['Chrome', 'Mobile Chrome', 'Chrome Headless', 'Chromium', 'Edge', 'Opera']);
const appleFamily = /^(?:iPhone|iPad|iPod|Macintosh|MacIntel|Mac)$/i;
const modelId = value => typeof value === 'string' &&
  /^(?=.{2,80}$)[\w][\w .,+()-]*$/.test(value) && !appleFamily.test(value) &&
  !/^(?:K|Linux|Android|unknown|wv|Mobile|Tablet|Generic.*)$/i.test(value) ? value : undefined;

const browserVersion = value => version.safeParse(value).success ? value.replace(/\.0\.0\.0$/, '') : 'Unknown';

export function identifyDevice(userAgent, hints = {}) {
  const ua = UAParser(userAgent);
  const os = hints.platform || ua.os.name || 'Unknown';
  const reducedAndroid = /Android 10; K(?:[;)])/.test(userAgent);
  let osVersion = hints.platform === os && hints.platformVersion !== '0.0.0' ? hints.platformVersion : undefined;
  if (os === 'Windows' && osVersion) {
    // Windows Client Hints expose a platform contract version.
    const major = Number(osVersion.split('.')[0]);
    osVersion = major >= 13 ? '11' : major >= 1 ? '10' : undefined;
  } else if (os === 'Linux') {
    osVersion = undefined;
  }
  osVersion ||= reducedAndroid || (os === 'Windows' && ua.os.version === '10') ||
    (os === 'macOS' && chromiumBrowsers.has(ua.browser.name) && ua.os.version === '10.15.7')
    ? 'Unknown' : ua.os.version || 'Unknown';

  const reportedModel = modelId(hints.model);
  const androidBuild = /Android[^;)]*;[^)]*?;\s*([^;()]+?)\s+Build\//i.exec(userAgent)?.[1] ||
    /Android[^;)]*;\s*([^;()]+?)\s+Build\//i.exec(userAgent)?.[1];
  const model = reportedModel || (!reducedAndroid && os === 'Android'
    ? modelId(androidBuild) || modelId(ua.device.model) : undefined);
  const vendor = reportedModel
    ? UAParser(`Mozilla/5.0 (Linux; Android 14; ${reportedModel} Build/TEST) AppleWebKit/537.36`).device.vendor
    : undefined;
  const manufacturer = vendor || ua.device.vendor ||
    (/^(?:iOS|macOS)$/.test(os) ? 'Apple' : /^(?:SM|GT|SCH|SGH|SHV|SAMSUNG)-/i.test(model || '') ? 'Samsung' :
      /^Pixel\b/i.test(model || '') ? 'Google' : 'Unknown');
  const commercialName = names.get(model?.toUpperCase()) ||
    (/^Pixel (?:[2-9]|1[0-9])(?:a| XL| Pro(?: XL| Fold)?)?$|^Pixel (?:Fold|Tablet)$/i.test(model || '') ? model : 'Unknown');

  let browser = ua.browser.name || 'Unknown';
  let release = ua.browser.version;
  if (chromiumBrowsers.has(browser) || browser === 'Unknown') {
    const brand = chromiumBrands.find(([label]) => hints.brands?.some(item => item.brand === label));
    if (brand) {
      const [label, family] = brand;
      const chrome = ['Chrome', 'Mobile Chrome', 'Chrome Headless'].includes(browser);
      if (browser === 'Unknown' || (chrome && ['Edge', 'Opera'].includes(family))) browser = family;
      if (browser === family || (chrome && ['Chrome', 'Chromium'].includes(family))) {
        release = hints.brands.find(item => item.brand === label).version;
      }
    }
  }

  let device = ua.device.type;
  if (device !== 'tablet' && (os === 'Android' || os === 'iOS')) {
    device = /\biPad\b/i.test(userAgent) || /^SM-[TX]/i.test(model || '') || model === 'Pixel Tablet' ||
      (os === 'Android' && hints.mobile !== true && !/\bMobile\b/.test(userAgent)) ? 'tablet' : 'mobile';
  }
  return {
    browser, os,
    device: device === 'tablet' ? 'Tablet' : device === 'mobile' || hints.mobile === true ? 'Mobile' :
      device || (os !== 'Unknown' ? 'Desktop' : 'Unknown'),
    intelligence: {
      manufacturer, model: model || 'Unknown', commercialName, osVersion, browserVersion: browserVersion(release),
      screen: hints.screen, viewport: hints.viewport,
    },
  };
}
