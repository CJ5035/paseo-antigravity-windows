// Transports on Windows launch through the Job Object helper, which providers prepare
// asynchronously before connecting. Tests that call createTransport directly get it here.
import { prepareWindowsHelper } from "../server/windows-job.ts";

if (process.platform === "win32") await prepareWindowsHelper();
