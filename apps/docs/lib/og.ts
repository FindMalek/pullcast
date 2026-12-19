/** `/og/site.png` for the landing page, `/og/docs/apps.png` for `/docs/apps`, `/og/docs.png` for `/docs`. */
export function ogImagePath(pageUrl?: string): string {
  return pageUrl ? `/og${pageUrl}.png` : "/og/site.png"
}
