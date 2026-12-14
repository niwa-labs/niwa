/** Entry point compiled once by `Bun.build` and embedded inline (CSP-hashed) before author code in sandboxed apps. */
import { installSandboxedBootstrap } from "./app-bootstrap.ts";

installSandboxedBootstrap();
