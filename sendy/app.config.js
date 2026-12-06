/**
 * Everything still lives in app.json. This file exists for one value that
 * cannot be written there: the path to the Firebase Android config.
 *
 * Expo reads app.json first and hands it here as `config`, so this is a thin
 * override rather than a migration - app.json stays the place to change
 * anything else.
 *
 * Why it cannot be static: `google-services.json` carries the project's Android
 * API key, and this repository is public. The file ships inside every APK and
 * so is not a password, but a key committed to a public repo gets scraped and
 * spent against the project's quota by people who never touched the app. It is
 * therefore uploaded to EAS as a file secret named GOOGLE_SERVICES_JSON; EAS
 * writes it onto the build machine and sets that variable to its path.
 *
 * Locally there is no such variable, so this falls back to the copy sitting
 * beside app.json - gitignored, and the one a developer downloads once from the
 * Firebase console.
 */
module.exports = ({ config }) => ({
  ...config,
  android: {
    ...config.android,
    googleServicesFile: process.env.GOOGLE_SERVICES_JSON ?? './google-services.json',
  },
});
