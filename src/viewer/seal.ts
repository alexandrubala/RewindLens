import { writeFileSync } from "node:fs";
import { readViewer, sealed, VIEWER } from "./viewer.ts";

writeFileSync(VIEWER, sealed(readViewer()));
