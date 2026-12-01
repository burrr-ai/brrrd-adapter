import { getRouteRegex } from "next/dist/shared/lib/router/utils/route-regex.js";

export function routeRegexFromPathname(pathname: string): string {
  return getRouteRegex(pathname, { includePrefix: true, includeSuffix: true }).re.source;
}
