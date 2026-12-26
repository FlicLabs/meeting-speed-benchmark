/**
 * Standard Chromium DevTools Protocol (CDP) network + CPU emulation profiles.
 * Matches standard Lighthouse / WebPageTest 4G and poor 3G / hotel Wi-Fi presets.
 */
export const NETWORK_PROFILES = {
  broadband: {
    label: 'Broadband Desktop (uncapped)',
    offline: false,
    downloadThroughput: -1,
    uploadThroughput: -1,
    latency: 0,
    cpuSlowdown: 1,
    viewport: { width: 1280, height: 800 },
    isMobile: false,
  },
  mobile4g: {
    label: '4G Mobile (1.6 Mbps down / 750 kbps up / 150 ms RTT / 4x CPU)',
    offline: false,
    downloadThroughput: Math.round((1.6 * 1024 * 1024) / 8),
    uploadThroughput: Math.round((750 * 1024) / 8),
    latency: 150,
    cpuSlowdown: 4,
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  },
  poor3g: {
    label: 'Poor 3G / Bad Hotel Wi-Fi (400 kbps down / 300 kbps up / 300 ms RTT / 4x CPU)',
    offline: false,
    downloadThroughput: Math.round((400 * 1024) / 8),
    uploadThroughput: Math.round((300 * 1024) / 8),
    latency: 300,
    cpuSlowdown: 4,
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  },
};

/**
 * Symmetric uplink bitrate caps enforced via RTCRtpSender.setParameters()
 * across all active video encodings during live equivalency runs.
 */
export const UPLINK_CAPS_BPS = {
  clean: null,          // Uncapped broadband
  hotelWifi350k: 350_000,
  severe4g150k: 150_000,
};
