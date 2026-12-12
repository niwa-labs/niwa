import "./fonts.css";
import "./styles.css";

import { mountCockpit } from "./boot.tsx";
import { applyTheme, readPreference } from "./preferences.ts";

const container = document.getElementById("root");
if (container === null) throw new Error("the page has no element to draw the cockpit in");
applyTheme(readPreference("theme") !== "light");
void mountCockpit(container);
