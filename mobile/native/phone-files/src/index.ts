import { registerPlugin } from "@capacitor/core";
import type { PiPhoneFilesPlugin } from "./definitions";

export type * from "./definitions";

export const PiPhoneFiles = registerPlugin<PiPhoneFilesPlugin>("PiPhoneFiles");
