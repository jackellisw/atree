import { afterAll } from "vitest";
import { removeTempDirs } from "./helpers.js";

/** Removes the temporary repos each test file made, once the file's tests and their servers are done with them. */
afterAll(removeTempDirs);
