import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowsClockwise } from "@phosphor-icons/react/ArrowsClockwise";
import { Check } from "@phosphor-icons/react/Check";
import { Copy } from "@phosphor-icons/react/Copy";
import { ShieldCheck } from "@phosphor-icons/react/ShieldCheck";
import { Trash } from "@phosphor-icons/react/Trash";
import { WarningCircle } from "@phosphor-icons/react/WarningCircle";
import { X } from "@phosphor-icons/react/X";
import type { SuccessList } from "../../autoCreateSuccessAccounts.js";

export type CopyMarker = { version: string; index: number };
type Props = {
  count: number | null | undefined;
  canClear: boolean;
  marker?: CopyMarker;
  onMarker: (value?: CopyMarker) => void;
  onCount: (count: number) => void;
  onClose: () => void;
};

const number = new Intl.NumberFormat("vi-VN").format;

export function SuccessAccountsDialog({ count, canClear, marker, onMarker, onCount, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const remove = useRef<HTMLButtonElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const [data, setData] = useState<SuccessList | null>(null);
  const [operation, setOperation] = useState<"load" | "clear" | "copy" | null>("load");
  const [confirming, setConfirming] = useState(false);
  const [notice, setNotice] = useState("");
  const [cleared, setCleared] = useState(false);
  const [changed, setChanged] = useState(false);
  const ticket = useRef(0);
  const rows = data?.rows ?? [];
  const copied = data && marker?.version === data.version ? marker.index : undefined;
  const stale = changed || (!!data && count != null && count !== rows.length);
  const allowDelete = canClear && !stale && rows.length > 0 && !operation;
  useEffect(() => {
    if (operation !== "clear" && (!canClear || stale)) setConfirming(false);
  }, [canClear, stale, operation]);

  const refresh = useCallback(async () => {
    const request = ++ticket.current;
    setOperation("load");
    setNotice("");
    setConfirming(false);
    setCleared(false);
    const next = await window.gologin.listAutoCreateSuccessAccounts().catch(() => null);
    if (request !== ticket.current) return;
    setData(next);
    setChanged(false);
    if (next) onCount(next.rows.length);
    setOperation(null);
  }, [onCount]);

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    void refresh();
    return () => { ticket.current++; element.close(); };
  }, [refresh]);

  useEffect(() => {
    if (data) {
      const selected = list.current?.querySelector<HTMLElement>("[data-copied=true]");
      if (selected) selected.scrollIntoView({ block: "nearest" });
      else if (list.current) list.current.scrollTop = 0;
    }
  }, [data]);

  useEffect(() => {
    if (confirming) cancel.current?.focus();
  }, [confirming]);

  function dismiss() {
    if (operation === "clear") return;
    if (!confirming) return onClose();
    setConfirming(false);
    requestAnimationFrame(() => remove.current?.focus());
  }

  async function copyRow(index: number) {
    if (!data || operation || confirming) return;
    setNotice("");
    const request = ++ticket.current;
    setOperation("copy");
    try {
      await navigator.clipboard.writeText(data.rows[index]);
      if (ticket.current === request) onMarker({ version: data.version, index });
    } catch {
      if (ticket.current === request) setNotice("Không thể sao chép dòng " + number(index + 1) + ". Hãy thử lại.");
    } finally { if (ticket.current === request) setOperation(null); }
  }

  async function clearRows() {
    if (!data || !confirming || !allowDelete) return;
    setOperation("clear");
    setNotice("");
    const result = await window.gologin.clearAutoCreateSuccessAccounts(data.version).catch(() => "failed" as const);
    setConfirming(false);
    setOperation(null);
    if (result === "cleared") {
      setCleared(true);
      onMarker(undefined);
      setData({ rows: [], version: "" });
      onCount(0);
    } else if (result === "changed") {
      setChanged(true);
    } else {
      if (result === "failed") setChanged(true);
      setNotice(result === "busy" ? "Vẫn còn kết quả đang xử lý. Hãy thử lại sau."
        : "Chưa xác nhận được việc xóa. Hãy tải lại danh sách để kiểm tra.");
    }
    requestAnimationFrame(() => close.current?.focus());
  }

  return <dialog className="ac-results" aria-labelledby="ac-results-title" ref={dialog}
    onCancel={event => { event.preventDefault(); dismiss(); }}>
    <header>
      <span className="ac-results-icon"><ShieldCheck size={27} weight="duotone" /></span>
      <div>
        <h2 id="ac-results-title">Tài khoản thành công</h2>
        <p>success_accounts.txt{data && <span> · {number(rows.length)} tài khoản</span>}</p>
      </div>
      <button type="button" title="Tải lại" aria-label="Tải lại danh sách" disabled={!!operation || confirming}
        onClick={refresh}><ArrowsClockwise size={20} /></button>
      <button ref={close} type="button" aria-label="Đóng" disabled={operation === "clear"} onClick={dismiss}><X size={20} /></button>
    </header>
    {stale && !notice && <p role="status" className="ac-results-message">Tệp đã thay đổi. Hãy tải lại danh sách để xem dữ liệu mới.</p>}
    {notice && <p role="alert" className="ac-results-message">{notice}</p>}
    {rows.length > 0 ? <>
      <div className="ac-results-columns" aria-hidden="true"><span>STT</span><span>Email</span><span>Thao tác</span></div>
      <ol ref={list} aria-label="Danh sách tài khoản">
        {rows.map((row, index) => <li key={index} data-copied={copied === index}>
          <span className="ac-results-index">{number(index + 1).padStart(2, "0")}</span>
          <span className="ac-results-email" title={row} dir="ltr">{row}</span>
          <button type="button" aria-label={"Copy dòng " + (index + 1)} disabled={!!operation || confirming}
            onClick={() => copyRow(index)}>
            {copied === index ? <><Check weight="bold" size={16} />Đã copy</> : <><Copy size={16} />Copy</>}
          </button>
        </li>)}
      </ol>
    </> : <div role="status" className="ac-results-empty">
      {operation === "load" ? "Đang tải danh sách…" : data ?
        <><span className="ac-results-icon"><Check size={24} weight="bold" /></span>{cleared ? "Đã xóa tất cả tài khoản trong tệp." : "Danh sách đang trống."}</> :
        <><WarningCircle size={30} />Không đọc được tệp.<button type="button" onClick={refresh}>Thử lại</button></>}
    </div>}
    {confirming ? <footer key="confirm" className="ac-results-confirm">
      <div role="alert"><strong>Xóa tất cả {number(rows.length)} tài khoản?</strong>
        <p>Tệp sẽ trống và không thể hoàn tác.</p></div>
      <button ref={cancel} type="button" disabled={operation === "clear"} onClick={dismiss}>Hủy</button>
      <button className="ac-results-delete" type="button" disabled={!allowDelete} onClick={clearRows}>
        {operation === "clear" ? "Đang xóa…" : "Xác nhận xóa"}
      </button>
    </footer> : <footer key="actions">
      <span role="status">{copied != null ? <><Check weight="bold" size={17} />Đã copy dòng {number(copied + 1)}</> : null}</span>
      {!canClear && !!rows.length && <p>Chỉ xóa sau khi Auto Create đã dừng hẳn.</p>}
      <button ref={remove} className="ac-results-delete" type="button" disabled={!allowDelete}
        onClick={() => { setNotice(""); setConfirming(true); }}><Trash size={17} />Xóa tất cả</button>
    </footer>}
  </dialog>;
}
