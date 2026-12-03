#!/usr/bin/env node
/**
 * The `dev-stack` executable (`contracts/guides/environments.md` "The local real stack"): an
 * adopter's package script runs `dev-stack up [<module>]`.
 */

import { runDevStackCli } from "../cli/main.js";

process.exitCode = await runDevStackCli(process.argv.slice(2), { cwd: process.cwd() });
