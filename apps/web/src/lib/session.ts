import { signOut } from "./auth.ts";
import { lockTreasury } from "./org.ts";
import { setSettings } from "./settings.ts";

/** End the local session completely: forget the org scope and any wallet seed. */
export function logOut() {
  lockTreasury();
  setSettings({ activeOrgNpub: undefined });
  signOut();
}
