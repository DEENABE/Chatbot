// Pins the exact SystemSettingsAdmin.ps1 that may run elevated. Regenerate with `npm run settings:admin-digest` after any change to
// that script; a test fails while the two disagree and SettingsElevator refuses to elevate a script that does not match.
export const ADMIN_SCRIPT_SHA256 =
  "a79b73afa3945a00ff7b26ea5e29c143a529fcf6c51535852815bb6ae9315f0f";
