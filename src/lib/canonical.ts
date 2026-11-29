export const SITE_ORIGIN = 'https://www.dunecamps.com';

export const CAMP_SLUG_ALIASES: Record<string, string> = {
  'bivouac-nomades-chigaga': 'bivouac-les-nomades',
  'bivouaclesnomades': 'bivouac-les-nomades',
};

export function normalizePathname(pathname: string): string {
  const withoutQueryOrHash = (pathname || '/').split(/[?#]/)[0];
  const lower = withoutQueryOrHash.toLowerCase();
  if (lower.length > 1 && lower.endsWith('/')) {
    return lower.slice(0, -1);
  }
  return lower || '/';
}

export function getCanonicalPath(pathname: string): string {
  const clean = normalizePathname(pathname);

  // 1. Foum Zguid Hub aliases -> /destinations/foum-zguid
  if (
    clean === '/destinations/foumzguid' ||
    clean === '/destination/foum-zguid' ||
    clean === '/destination/foumzguid' ||
    clean === '/foum-zguid' ||
    clean === '/foumzguid'
  ) {
    return '/destinations/foum-zguid';
  }

  // 2. Destination-nested camp aliases -> /camps/:slug
  const nestedCampMatch = clean.match(
    /^\/destinations?\/foum-?zguid\/([^/]+)$/
  );
  if (nestedCampMatch) {
    const slug = nestedCampMatch[1];
    return `/camps/${CAMP_SLUG_ALIASES[slug] || slug}`;
  }

  // 3. Camp slug aliases -> /camps/:canonicalSlug
  const campMatch = clean.match(/^\/camps\/([^/]+)$/);
  if (campMatch) {
    const slug = campMatch[1];
    return `/camps/${CAMP_SLUG_ALIASES[slug] || slug}`;
  }

  // 4. Program route aliases -> /foum-zguid/:slug
  const programMatch = clean.match(/^\/programs\/([^/]+)$/);
  if (programMatch) {
    return `/foum-zguid/${programMatch[1]}`;
  }

  return clean;
}

export function getCanonicalUrl(pathname: string): string {
  const canonicalPath = getCanonicalPath(pathname);
  return `${SITE_ORIGIN}${canonicalPath === '/' ? '/' : canonicalPath}`;
}
