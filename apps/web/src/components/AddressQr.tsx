import { useState } from "react";
import { QRCodeSVG } from "qrcode.react";

/** Payment URI for a receive address — wallet scanners understand these
 *  schemes; a bare Spark address has no URI scheme, so it copies verbatim. */
function receiveUri(address: string, kind: "spark" | "onchain" | "lightning"): string {
  if (kind === "onchain") return `bitcoin:${address}`;
  if (kind === "lightning") return `lightning:${address}`;
  return address;
}

/** A "QR" button that toggles an inline scannable code for one receive
 *  address. Kept small so it sits next to the existing Copy affordance. */
export function AddressQr({
  address,
  kind,
  label,
}: {
  address: string;
  kind: "spark" | "onchain" | "lightning";
  label: string;
}) {
  const [show, setShow] = useState(false);
  return (
    <div className="flex items-center gap-3">
      <button
        onClick={() => setShow((v) => !v)}
        className="text-[11px] text-primary hover:underline flex items-center gap-1"
      >
        {show ? "Hide QR" : "Show QR"}
      </button>
      {show && (
        <div className="flex flex-col items-center gap-2 rounded-lg border border-border bg-white p-3">
          <QRCodeSVG
            value={receiveUri(address, kind)}
            size={160}
            level="M"
            marginSize={2}
          />
          <span className="text-[10px] font-mono text-neutral-600">{label}</span>
        </div>
      )}
    </div>
  );
}
