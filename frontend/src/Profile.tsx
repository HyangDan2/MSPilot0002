import React, { useEffect, useRef, useState } from "react";

export const avatarSource = (ref?: string) =>
  ref && /^\/agentplace\/avatars\/(?:overlord\/)?[0-9a-f]{32}\.webp$/.test(ref) ? ref : undefined;

export type PublicProfile = {
  id: string;
  display_name: string;
  description?: string;
  avatar?: string;
};

export function presenceLabel(presence?: string) {
  if (presence === "online") return "Online";
  if (presence === "offline") return "Offline";
  return "Unknown";
}

export function LastActivity({ timestamp }: { timestamp?: number | null }) {
  if (!timestamp) return <span>마지막 활동 기록 없음</span>;
  const date = new Date(timestamp * 1000);
  return <span>마지막 활동 <time dateTime={date.toISOString()}>{date.toLocaleString()}</time></span>;
}

export function Avatar({ id, name, image, size = "md", presence, activityAt, onClick }: {
  id: string; name: string; image?: string; size?: "sm" | "md"; presence?: string; activityAt?: number | null; onClick?: () => void;
}) {
  const src = avatarSource(image);
  const [failed, setFailed] = useState<string>();
  const colors = ["#6246a6", "#8c3b60", "#226180", "#226657", "#6d4d23"];
  const hue = Array.from(id).reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) >>> 0, 0);
  const style = { backgroundColor: id === "admin" ? "#4c2f9e" : colors[hue % colors.length] };
  const status = presence ? `${presenceLabel(presence)} · ${activityAt ? new Date(activityAt * 1000).toLocaleString() : "마지막 활동 기록 없음"}` : undefined;
  const content = <>
    {src && failed !== src
      ? <img src={src} alt="" onError={() => setFailed(src)} draggable={false} />
      : Array.from(name || id)[0]?.toUpperCase()}
    {presence && <i className={`dot ${presence}`} title={status} aria-hidden="true" />}
  </>;
  return onClick
    ? <button type="button" className={`avatar ${size}`} style={style} title={status} onClick={onClick} aria-label={`${name} 프로필`}>{content}</button>
    : <span className={`avatar ${size}`} style={style} title={status}>{content}</span>;
}

export function ProfileFields({ profile, change, id, avatar, commitImage, busy, cropBusy }: {
  profile: { display_name: string; description: string };
  change: (field: "display_name" | "description", value: string) => void;
  id: string; avatar?: string; commitImage: (value: string | null | undefined) => void;
  busy: boolean; cropBusy: (value: boolean) => void;
}) {
  const [photo, setPhoto] = useState<HTMLImageElement>();
  const [preview, setPreview] = useState("");
  const [removed, setRemoved] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState("");
  const [zoom, setZoom] = useState(1);
  const [x, setX] = useState(50);
  const [y, setY] = useState(50);
  const canvas = useRef<HTMLCanvasElement>(null);
  const request = useRef(0);

  useEffect(() => () => { request.current += 1; }, []);
  useEffect(() => {
    if (!photo || !canvas.current) return;
    const context = canvas.current.getContext("2d");
    if (!context) return;
    const edge = Math.min(photo.naturalWidth, photo.naturalHeight) / zoom;
    context.clearRect(0, 0, 256, 256);
    context.drawImage(photo, (photo.naturalWidth - edge) * x / 100, (photo.naturalHeight - edge) * y / 100, edge, edge, 0, 0, 256, 256);
  }, [photo, zoom, x, y]);

  const selectImage = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    const selection = ++request.current;
    setPhoto(undefined);
    setError("");
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.type) || file.size > 8 * 1024 * 1024) {
      cropBusy(false);
      setError("8MB 이하의 JPG, PNG, WebP 이미지를 선택하세요.");
      return;
    }
    cropBusy(true);
    try {
      const source = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
      });
      const image = new Image();
      image.src = source;
      await image.decode();
      if (selection !== request.current) return;
      if (image.naturalWidth * image.naturalHeight > 16_000_000) throw new Error();
      setX(50);
      setY(50);
      setZoom(1);
      setPhoto(image);
    } catch {
      if (selection === request.current) {
        cropBusy(false);
        setError("이미지를 읽을 수 없거나 해상도가 너무 큽니다.");
      }
    }
  };

  return <fieldset className="profile-fields" disabled={busy}>
    <legend>프로필</legend>
    <div className="field"><label>닉네임
      <input value={profile.display_name} onChange={(e) => change("display_name", e.target.value)} />
    </label></div>
    <div className="field"><label>소개
      <textarea rows={2} value={profile.description} onChange={(e) => change("description", e.target.value)} />
    </label></div>
    <div className="profile-photo">
      {preview && !removed ? <img className="crop-preview" src={preview} alt="아바타 미리보기" />
        : <Avatar id={id} name={profile.display_name} image={removed ? undefined : avatar} />}
      <div className="field"><label>프로필 이미지
        <input type="file" accept="image/jpeg,image/png,image/webp" onChange={selectImage} />
      </label></div>
      {(avatar || preview) && !removed && !photo && <button type="button" className="pill-btn" onClick={() => setConfirm(true)}>이미지 제거</button>}
    </div>
    {error && <p role="alert" className="err">{error}</p>}
    {photo && <div className="crop-editor">
      <canvas className="crop-preview" ref={canvas} width={256} height={256} aria-label="원형 크롭 미리보기" />
      <div>
        <label>확대 <input type="range" min={1} max={3} step={0.05} value={zoom} onChange={(e) => setZoom(+e.target.value)} /></label>
        <label>가로 <input type="range" min={0} max={100} value={x} onChange={(e) => setX(+e.target.value)} /></label>
        <label>세로 <input type="range" min={0} max={100} value={y} onChange={(e) => setY(+e.target.value)} /></label>
        <button type="button" className="pill-btn" onClick={() => { setPhoto(undefined); cropBusy(false); }}>크롭 취소</button>
        <button type="button" className="pill-btn primary" onClick={() => {
          const crop = canvas.current;
          if (!crop) return;
          // Leave room for the existing manifest fields within the 64 KiB proxy limit.
          let data = crop.toDataURL("image/webp", 0.86);
          if (data.length > 48_000) data = crop.toDataURL("image/webp", 0.65);
          if (data.length > 48_000) data = crop.toDataURL("image/jpeg", 0.72);
          if (data.length > 48_000) data = crop.toDataURL("image/jpeg", 0.5);
          if (data.length > 48_000) {
            setError("전송 크기 제한 안으로 이미지를 줄일 수 없습니다.");
            return;
          }
          setError("");
          setPreview(data);
          setRemoved(false);
          setPhoto(undefined);
          commitImage(data.split(",")[1]);
          cropBusy(false);
        }}>크롭 적용</button>
      </div>
    </div>}
    {confirm && <div className="modal-backdrop" onClick={(e) => e.stopPropagation()}>
      <div className="modal" role="alertdialog" aria-modal="true" aria-label="프로필 이미지 제거">
        <div className="modal-head"><h3>프로필 이미지를 제거할까요?</h3></div>
        <p>저장하면 기본 이니셜 아바타로 돌아갑니다.</p>
        <div className="dialog-actions">
          <button type="button" className="pill-btn" autoFocus onClick={() => setConfirm(false)}>취소</button>
          <button type="button" className="pill-btn primary" onClick={() => {
            setConfirm(false);
            setRemoved(true);
            setPreview("");
            commitImage(avatar ? null : undefined);
          }}>제거</button>
        </div>
      </div>
    </div>}
  </fieldset>;
}
