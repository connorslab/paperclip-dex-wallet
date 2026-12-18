// BasicSwap.headerSignedVersions. No secret-hash markets are enabled here.
export function threshold(kind) {
  if (kind === 5) return 9;
  if (kind === 7) return 2;
  if (kind === 1) return 6;
  throw Error("Unsupported swap protocol");
}

// Both fork generations sign stock XBT offers with PARTICIPANT_OFFER_VERSION
// (9) for reporting, even on EVM. A 2.1 ad with that value cannot establish
// 2.3 support. Pick the common bid version once, before signing anything.
export async function negotiate(a, ad) {
  const current = threshold(a.kind);
  if (a.protocol < current || (ad.bound && !ad.headerSigned)) return current - 1;
  if (ad.bound === false && a.protocol === 9 && [a.get,a.pay].includes("XBT")) return current - 1;
  return current;
}

// Pre-upgrade journals were all created with 8 (adaptor) or 1 (EVM).
export function bidVersion(a) {
  const current = threshold(a.kind);
  const v = a.bidProtocol === undefined ? current - 1 : a.bidProtocol;
  if (v !== current - 1 && !(v === current && a.protocol >= current))
    throw Error("Invalid saved bid protocol");
  return v;
}
export const needsHeader = a => bidVersion(a) >= threshold(a.kind);
export const negotiated = (a,m) => !needsHeader(a) || (m?.headerSigned === true && m.bound === true);
