import os from 'node:os'
import path from 'node:path'

/** Expands a leading ~ to the home folder. Pass the server's home and path.posix.join for remote paths. */
export const expandHome = (p: string, home = os.homedir(), join = path.join): string =>
  /^~(?=$|[\\/])/.test(p) ? join(home, p.slice(1)) : p
