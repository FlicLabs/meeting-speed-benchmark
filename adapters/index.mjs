/**
 * Public meeting platform adapters for cold/warm join-screen benchmarking.
 * Add your own platform via PR! Keep selectors public and reproducible.
 */
export const ADAPTERS = {
  meetful: {
    name: 'Meetful',
    url: 'https://meetful.com/',
    // Wait until a primary join / start meeting control is visible and clickable
    readySelector: 'button, a[data-start], [data-start]',
    notes: 'No sign-in or app download required on desktop or mobile web.',
  },
  zoom: {
    name: 'Zoom Web',
    url: 'https://app.zoom.us/wc/join',
    readySelector: 'input[type="text"], #join-confno, button',
    notes: 'Public web join door. Live in-call WebRTC requires host auth or native client.',
  },
  meet: {
    name: 'Google Meet',
    url: 'https://meet.google.com/',
    readySelector: 'button, a[href*="accounts.google.com"]',
    notes: 'Consumer room links redirect signed-out guests to accounts.google.com; pass --url for a signed-in room.',
  },
  teams: {
    name: 'Microsoft Teams Web',
    url: 'https://teams.live.com/free',
    readySelector: 'button, a',
    notes: 'Mobile browsers redirect to an unsupported-browser app-install wall.',
  },
  jitsi: {
    name: 'Jitsi Meet (meet.jit.si)',
    url: 'https://meet.jit.si/',
    readySelector: 'input, button',
    notes: 'Open-source browser WebRTC meeting platform.',
  },
  whereby: {
    name: 'Whereby',
    url: 'https://whereby.com/',
    readySelector: 'a, button',
    notes: 'Browser-based meeting rooms; pass --url for a specific room link.',
  },
};
