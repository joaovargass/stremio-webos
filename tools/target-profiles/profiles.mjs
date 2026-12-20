/** Named browser target profiles. Features apply when minChrome/minSafari is greater than the profile ceiling. */

/** @typedef {{ id: string, label: string, chromeVersion?: number, safariVersion?: number }} TargetProfile */

/** @type {Record<string, TargetProfile>} */
export const PROFILES = {
  "samsung-m63": {
    id: "samsung-m63",
    label: "Samsung Tizen 5.0 (Chromium M63)",
    chromeVersion: 63,
  },
  "lg-chrome68": {
    id: "lg-chrome68",
    label: "LG webOS Chrome 68 class",
    chromeVersion: 68,
  },
  "lg-chrome120": {
    id: "lg-chrome120",
    label: "LG webOS 25 (Chromium 120)",
    chromeVersion: 120,
  },
  "mac-safari": {
    id: "mac-safari",
    label: "macOS Safari 16.4",
    safariVersion: 16.4,
  },
  "web-modern": {
    id: "web-modern",
    label: "Modern desktop Chrome 120",
    chromeVersion: 120,
  },
};

export const PROFILE_IDS = Object.keys(PROFILES);

export function featureApplies(feature, profile) {
  if (feature.minChrome == null || feature.minSafari == null) {
    throw new Error(`Feature ${feature.id} needs minChrome and minSafari`);
  }
  if (profile.safariVersion != null) return feature.minSafari > profile.safariVersion;
  return feature.minChrome > (profile.chromeVersion ?? 0);
}

export function featureDetail(feature, profile) {
  if (profile.safariVersion != null) return `Safari ${feature.minSafari}+`;
  return `Chrome ${feature.minChrome}+`;
}
