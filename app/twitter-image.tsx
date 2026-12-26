import OpenGraphImage from './opengraph-image';

export const alt =
  'Free Invoice — 0% platform fee PDF invoice generator with 18 ISO currencies, direct bank transfers, and payment links';
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';

export default function TwitterImage() {
  return OpenGraphImage();
}
