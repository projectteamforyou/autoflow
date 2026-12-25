import { shell } from "../platform";

/**
 * Google Play: an app may not name a price or link to a payment outside Play for something used in the app. The Android app
 * therefore sells nothing and says so; a license bought elsewhere is entered as a key or comes with the account.
 * https://support.google.com/googleplay/android-developer/answer/10281818
 */
export const sellsLicenses = shell !== "capacitor";
