/**
 * WallPreview — state.resolution のアスペクト比に追従するプレビュー。
 *
 *  - 背景は別コンポーネント `BackgroundCanvas` に分離。
 *    `background` / `resolution` の参照変化時のみ Canvas を再描画する（Phase 4d 最適化）。
 *    バッキングストアは**表示サイズ × devicePixelRatio**（実解像度で頭打ち）で確保し、
 *    再描画は `requestAnimationFrame` で 1 フレームに合体させる。実解像度で持つと
 *    カラーピッカーのドラッグ 1 イベントごとに MB 級の再確保とフル解像度の再合成が走る。
 *    エクスポートは `buildPack` が独立にフル解像度で描くのでプレビュー品質とは無関係。
 *  - エリア（main / locked / preparing[i]）はドラッグ移動・8 ハンドルでリサイズ。
 *    Ctrl/⌘+クリックで複数選択でき、選択中のエリアはドラッグでまとめて移動する
 *    （Shift はドラッグ中のスナップ無効に割当済みのため、トグルには使わない）。
 *    リサイズハンドルは単独選択のときだけ表示する（グループリサイズは非対応）。
 *  - 選択中の画像レイヤ（`fit:'manual'`）と図形レイヤも同様に move/resize（レイヤは複数選択の
 *    対象外）。レイヤの操作枠は**背景タブ表示中だけ**出す。エリアより手前に置くため、
 *    他タブに残すと、選択したままのレイヤがエリアのドラッグを横取りする。
 *  - `boxMode` でエリア枠（レイアウト）/ レイヤ操作枠（背景）の表示を切り替える。
 *    非表示の枠は描画しない＝操作もできない（見た目の確認用）。
 *  - スナップ: キャンバス端と中央、他エリアの辺・中央、他レイヤ（図形・手動配置の画像）の辺・中央へ
 *    磁着（プレビュー基準 6px）。Shift で無効化。`snapMode` で吸着先（エリア / レイヤ）を絞れ、
 *    `boxMode` で枠を隠している側には吸着しない（見えない線に吸い付かないように）。
 *    複数選択の移動では**選択全体の外接矩形**の辺・中央で判定する（指示線も同じ基準）。
 *  - ドラッグ中は `x,y / w×h` のオーバーレイ表示。
 *  - エリアは SeedQueue と同じ計算（core/instanceLayout.ts）でインスタンス 1 枚ずつのタイルに
 *    分けて描く。番号は SeedQueue の並び順（行優先）。padding の溝は背景が透けて見える。
 *    locked のタイルには 1 枚目の Lock 画像を SeedQueue と同じ規則（左上・高さ合わせ）で重ねる。
 *  - キーボード: エリア / レイヤ枠は Tab でフォーカスでき、矢印で 1px、Shift+矢印で 10px 動かす
 *    （選択中の複数エリアはまとめて動く）。
 *  - 表示サイズは使える幅と高さの両方に収める（md 以上。狭幅は幅基準で縦に伸びる）。
 *
 * 不変条件: 全 state mutation は store アクション経由（座標は store 側で `floorArea`/`floorCell`）。
 */

import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  MAX_DIMENSION,
  MIN_COORDINATE,
  boundingBox,
  floorCell,
  realToPreview,
} from '../core/coords';
import { instanceCells } from '../core/instanceLayout';
import { renderBackgroundToCanvas } from '../core/renderBackground';
import type {
  AreaCell,
  BackgroundLayer,
  LockImage,
  MainArea,
  Resolution,
  VisibleArea,
  WallState,
} from '../core/state';
import { useObjectUrl } from '../hooks/useObjectUrl';
import {
  DEFAULT_AREA_SELECTION,
  useWallStore,
  type AreaMove,
  type AreaTarget,
} from '../store/useWallStore';
import { snapMove, snapResize, type Handle } from './snap';
import { cn } from './ui/cn';

// ---------------------------------------------------------------------------
// 操作対象の識別子
// ---------------------------------------------------------------------------

type AreaRef =
  | AreaTarget
  | { kind: 'layer'; layerId: string };

type Mode = { type: 'move' } | { type: 'resize'; handle: Handle };

/** 選択集合の membership 判定・スナップ候補の除外に使う安定キー。 */
function areaRefKey(ref: AreaRef): string {
  switch (ref.kind) {
    case 'main':
      return 'main';
    case 'locked':
      return 'locked';
    case 'preparing':
      return `preparing:${ref.index}`;
    case 'layer':
      return `layer:${ref.layerId}`;
  }
}

// 描画・選択判定で使い回す固定参照（毎レンダーの再生成とキー書式の手書きを避ける）
const MAIN_REF: AreaRef = { kind: 'main' };
const LOCKED_REF: AreaRef = { kind: 'locked' };
const MAIN_KEY = areaRefKey(MAIN_REF);
const LOCKED_KEY = areaRefKey(LOCKED_REF);

/** 選択集合から layer を除いて AreaTarget[] に絞る（選択にはエリアしか入らない）。 */
function areaTargets(refs: readonly AreaRef[]): AreaTarget[] {
  return refs.filter((r): r is AreaTarget => r.kind !== 'layer');
}

/**
 * 複数選択ドラッグの開始閾値（CSS px）。この距離を超えるまでは store に反映しない。
 * 超えずに離した場合は「クリック」とみなし、押したメンバーの単独選択へ縮退する
 * （選択済みメンバーの上でも通常クリックで単独選択に戻れるようにするため）。
 */
const GROUP_DRAG_START_THRESHOLD_CSS = 3;

interface DragItem {
  ref: AreaRef;
  startCell: AreaCell;
}

interface DragState {
  mode: Mode;
  /** move: 選択中の全エリア（1..N）。resize / layer: 必ず 1 件。 */
  items: DragItem[];
  /**
   * pointerdown されたエリア。move かつ複数選択で、閾値を超えずに離された
   * 「クリック」のとき、このエリアの単独選択へ縮退させる。
   */
  pressedRef: AreaRef | null;
  /** 複数選択の move が開始閾値を一度でも超えたか。 */
  moved: boolean;
  /**
   * ドラッグ中は不変な派生値。開始時と startCellRefreshed の読み直し後に
   * initDragDerived で再計算する（pointermove ごとの再確保を避ける）。
   *  - bbox0: 開始時セル群の外接矩形（move のスナップ・移動量の基準）
   *  - maxStartX/Y: メンバー x/y の最大値。クランプ境界（±MAX_DIMENSION）でも
   *    グループの剛体性が壊れないよう、移動量の上限を導くのに使う
   *  - cand: スナップ候補（移動中メンバーを除外済み。他エリアはドラッグ中に変化しない）
   */
  bbox0: AreaCell;
  maxStartX: number;
  maxStartY: number;
  cand: { xs: number[]; ys: number[] };
  startClientX: number;
  startClientY: number;
  /**
   * items の startCell を最初の pointermove で store から読み直したか。
   * 数値入力欄の blur コミットは pointerdown の後・最初の pointermove の前に発火するため、
   * pointerdown 時に捕捉した startCell はコミット直前の旧値であり得る。
   * そのまま全フィールドを dispatch すると、blur でコミットした値を旧値で巻き戻してしまう。
   */
  startCellRefreshed: boolean;
  pxToRealX: number;
  pxToRealY: number;
  /**
   * 直前に dispatch した整数セル（move では選択全体の外接矩形）とスナップヒット。
   * store の `mergeAreaPatch` は常に新しい area/layout オブジェクトを作るため、
   * 整数化した結果が前回と同じでも再レンダリング＋永続化まで走ってしまう。
   * 主に効くのは、スナップ線に磁着している間（閾値内のポインタ移動はすべて
   * 同じセルに丸められる）と、1 CSS px 未満しか動かない高レートのポインタ入力。
   */
  lastCell: AreaCell | null;
  lastHitX: number | null;
  lastHitY: number | null;
}

const HANDLE_LIST: Handle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

/**
 * 枠の色と、その上に白文字のラベルを載せる一段濃い色（白文字で 4.5:1 以上）。
 * 枠の色のまま白文字にすると、オレンジ・緑は 3.3〜3.6:1 しか出ない。
 * main はアプリの Primary（App.css のトークン。ダークでは彩度を落とした青）に揃える。
 * CSS 変数を含むので、透過は `${color}1a` ではなく color-mix で作り、SVG は style で塗る。
 */
const AREA_COLORS = {
  main: { line: 'var(--c-primary)', ink: 'var(--c-primary-hover)' },
  locked: { line: '#ea580c', ink: '#c2410c' },
  preparing: { line: '#16a34a', ink: '#15803d' },
  layer: { line: '#9333ea', ink: '#7e22ce' },
} as const;
const SNAP_PX_PREVIEW = 6;
const MIN_SIZE = 1;

/**
 * タイルとして描くインスタンス数の上限。rows×columns は最大 1024×1024 まで入力できるが、
 * 実用は数十枚まで。超えたらタイルを描かず枠だけにする（SVG 要素数で描画が詰まらないように）。
 */
const MAX_DRAWN_TILES = 400;
/** タイル番号を出す最小の短辺（プレビュー px）。これより小さいと数字が潰れる。 */
const MIN_NUMBERED_TILE = 16;
/** 矢印キーで動かす量（実 px）。Shift 併用時は大きい方。 */
const NUDGE_STEP = 1;
const NUDGE_STEP_LARGE = 10;
/** 矢印キーで動かした後、座標オーバーレイを出しておく時間。 */
const NUDGE_OVERLAY_MS = 900;

const NUDGE_KEYS: Record<string, readonly [number, number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

const handleClass: Record<Handle, string> = {
  nw: 'left-0 top-0 -translate-x-1/2 -translate-y-1/2 cursor-nwse-resize',
  n: 'left-1/2 top-0 -translate-x-1/2 -translate-y-1/2 cursor-ns-resize',
  ne: 'right-0 top-0 translate-x-1/2 -translate-y-1/2 cursor-nesw-resize',
  e: 'right-0 top-1/2 translate-x-1/2 -translate-y-1/2 cursor-ew-resize',
  se: 'right-0 bottom-0 translate-x-1/2 translate-y-1/2 cursor-nwse-resize',
  s: 'left-1/2 bottom-0 -translate-x-1/2 translate-y-1/2 cursor-ns-resize',
  sw: 'left-0 bottom-0 -translate-x-1/2 translate-y-1/2 cursor-nesw-resize',
  w: 'left-0 top-1/2 -translate-x-1/2 -translate-y-1/2 cursor-ew-resize',
};

// ---------------------------------------------------------------------------
// 背景キャンバス（独立コンポーネント、background / resolution 変化時のみ再描画）
// ---------------------------------------------------------------------------

/**
 * バッキングストア確保時の DPR 上限。HiDPI で無駄に巨大な canvas を作らないための頭打ち。
 */
const MAX_PREVIEW_DPR = 2;

/**
 * `devicePixelRatio` を購読する。DPI の違うモニタへウィンドウを移動したり
 * OS の表示スケールを変えても CSS px サイズは変わらず ResizeObserver も鳴らないため、
 * これが無いとバッキングストアが古い DPR のまま取り残されてプレビューがボヤける。
 *
 * 現在値ちょうどにマッチするメディアクエリを張り、外れた瞬間に読み直す定石。
 */
function useDevicePixelRatio(): number {
  const [dpr, setDpr] = useState(() => window.devicePixelRatio || 1);
  useEffect(() => {
    const mql = window.matchMedia(`(resolution: ${dpr}dppx)`);
    const onChange = () => setDpr(window.devicePixelRatio || 1);
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, [dpr]);
  return dpr;
}

interface BackgroundCanvasProps {
  background: WallState['background'];
  resolution: Resolution;
  /** CSS 表示サイズ（プレビュー px）。バッキングストアはこれ × DPR で確保する。 */
  preview: Resolution;
}

const BackgroundCanvas = memo(function BackgroundCanvas({
  background,
  resolution,
  preview,
}: BackgroundCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rawDpr = useDevicePixelRatio();
  const dpr = Math.min(rawDpr, MAX_PREVIEW_DPR);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (preview.width <= 0 || preview.height <= 0) return;
    if (resolution.width <= 0 || resolution.height <= 0) return;

    let cancelled = false;
    // カラーピッカーのドラッグ・スライダー・数値入力の 1 ストロークごとに
    // `background` の参照が変わりこの effect が再実行される。rAF で 1 フレームに
    // 合体させ、追い越されたフレームは cleanup で捨てる。
    const frame = requestAnimationFrame(() => {
      if (cancelled) return;
      // 実解像度を超えて確保しても情報量は増えないので上限にする。
      const w = Math.max(
        1,
        Math.min(Math.round(preview.width * dpr), resolution.width),
      );
      const h = Math.max(
        1,
        Math.min(Math.round(preview.height * dpr), resolution.height),
      );
      // canvas.width/height への代入は、同じ値でもバッキングストアの再確保＋
      // ゼロ埋めを伴う（HTML 仕様）。サイズが変わったときだけ代入する。
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
      void renderBackgroundToCanvas(
        canvas,
        background,
        resolution,
        () => cancelled,
      ).catch((e) => {
        if (!cancelled) console.error('background render failed', e);
      });
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
    };
    // preview は毎回新しいオブジェクトになり得るので実数値で依存を取る。
  }, [background, resolution, preview.width, preview.height, dpr]);

  return (
    <canvas
      ref={canvasRef}
      className="pointer-events-none absolute inset-0"
      style={{ width: '100%', height: '100%' }}
    />
  );
});

// ---------------------------------------------------------------------------
// Lock 画像（locked のタイルに重ねる）
// ---------------------------------------------------------------------------

/** 縦に並んだアニメーションのフレーム（1 枚なら frames=1）を含む画像の寸法。 */
interface LockSprite {
  url: string;
  /** 1 フレームの 幅 / 高さ。 */
  aspect: number;
  frames: number;
}

/**
 * `.mcmeta` の animation から 1 フレームの高さを決める。Minecraft は width/height の指定が
 * 無ければ短辺の正方形フレームとして切る。animation が無ければ画像全体で 1 フレーム。
 */
function frameHeightOf(image: LockImage, w: number, h: number): number {
  const anim = image.mcmetaExtra?.animation;
  if (!anim || typeof anim !== 'object') return h;
  const a = anim as { width?: unknown; height?: unknown };
  if (typeof a.height === 'number' && a.height > 0) return a.height;
  if (typeof a.width === 'number' && a.width > 0) return a.width;
  return Math.min(w, h);
}

/**
 * プレビューに出す Lock 画像。SeedQueue は複数枚から抽選するが、プレビューは 1 枚目
 * （`lock.png`）で代表させる。Lock が無効（透明の lock.png）、または画像 0 枚
 * （mod 内蔵の画像）のときは null。
 */
function useLockSprite(): LockSprite | null {
  const lockImages = useWallStore((s) => s.wall.lockImages);
  const first = lockImages.enabled ? lockImages.images[0] : undefined;
  const url = useObjectUrl(first?.source);
  const [loaded, setLoaded] = useState<{
    url: string;
    w: number;
    h: number;
  } | null>(null);

  useEffect(() => {
    if (!url) return;
    let alive = true;
    const img = new Image();
    img.onload = () => {
      if (alive) setLoaded({ url, w: img.naturalWidth, h: img.naturalHeight });
    };
    img.src = url;
    return () => {
      alive = false;
    };
  }, [url]);

  return useMemo(() => {
    if (!first || !url || loaded?.url !== url) return null;
    if (loaded.w <= 0 || loaded.h <= 0) return null;
    const frameH = frameHeightOf(first, loaded.w, loaded.h);
    return {
      url,
      aspect: loaded.w / frameH,
      frames: Math.max(1, loaded.h / frameH),
    };
  }, [first, url, loaded]);
}

// ---------------------------------------------------------------------------
// 既存セルからハンドル方向の delta を当てて新セルを計算
// ---------------------------------------------------------------------------

function applyResize(
  start: AreaCell,
  handle: Handle,
  dxReal: number,
  dyReal: number,
): AreaCell {
  let { x, y, width, height } = start;
  switch (handle) {
    case 'nw': x += dxReal; y += dyReal; width -= dxReal; height -= dyReal; break;
    case 'n':  y += dyReal; height -= dyReal; break;
    case 'ne': y += dyReal; width += dxReal; height -= dyReal; break;
    case 'e':  width += dxReal; break;
    case 'se': width += dxReal; height += dyReal; break;
    case 's':  height += dyReal; break;
    case 'sw': x += dxReal; width -= dxReal; height += dyReal; break;
    case 'w':  x += dxReal; width -= dxReal; break;
  }
  if (width < MIN_SIZE) {
    if (handle === 'nw' || handle === 'w' || handle === 'sw') {
      x = start.x + start.width - MIN_SIZE;
    }
    width = MIN_SIZE;
  }
  if (height < MIN_SIZE) {
    if (handle === 'nw' || handle === 'n' || handle === 'ne') {
      y = start.y + start.height - MIN_SIZE;
    }
    height = MIN_SIZE;
  }
  return { x, y, width, height };
}

/**
 * 縦横比を開始セルに合わせる（画像レイヤの「縦横比を保つ」）。
 * 辺のハンドルは動かした軸に合わせて反対の軸を中央基準で伸縮し、角のハンドルは
 * 変化の大きい軸に合わせて、つかんだ角の対角を固定する。
 */
function keepAspect(cell: AreaCell, start: AreaCell, handle: Handle): AreaCell {
  const ratio = start.width / start.height;
  let { x, y, width, height } = cell;
  const byWidth =
    handle === 'e' || handle === 'w'
      ? true
      : handle === 'n' || handle === 's'
        ? false
        : Math.abs(width / start.width - 1) >= Math.abs(height / start.height - 1);
  if (byWidth) height = Math.max(MIN_SIZE, width / ratio);
  else width = Math.max(MIN_SIZE, height * ratio);
  if (handle === 'e' || handle === 'w') y = start.y + (start.height - height) / 2;
  else if (handle === 'n' || handle === 's') x = start.x + (start.width - width) / 2;
  else {
    if (handle.includes('n')) y = start.y + start.height - height;
    if (handle.includes('w')) x = start.x + start.width - width;
  }
  return { x, y, width, height };
}

/** 整数化済みセル同士の同値判定（ドラッグ中の無駄な store 更新を抑えるため）。 */
function sameCell(a: AreaCell | null, b: AreaCell): boolean {
  return (
    a !== null &&
    a.x === b.x &&
    a.y === b.y &&
    a.width === b.width &&
    a.height === b.height
  );
}

/**
 * resize / move 共通の dedupe。前回 dispatch した結果と比較し、変化があれば
 * 記録して true を返す。false のときは store 更新もオーバーレイ更新も不要
 * （store 側は floorArea するので、floor 後が同じなら state は 1bit も変わらない）。
 */
function rememberDragResult(
  drag: DragState,
  cell: AreaCell,
  hitX: number | null,
  hitY: number | null,
): boolean {
  if (
    sameCell(drag.lastCell, cell) &&
    drag.lastHitX === hitX &&
    drag.lastHitY === hitY
  ) {
    return false;
  }
  drag.lastCell = cell;
  drag.lastHitX = hitX;
  drag.lastHitY = hitY;
  return true;
}

// ---------------------------------------------------------------------------
// プレビューサイズ
// ---------------------------------------------------------------------------

/**
 * 幅いっぱいに取り、それが高さに収まらなければ高さに合わせる。高さは md 以上で
 * 列の高さに縛られたときだけ効く（狭幅では入れ物が中身の高さに伸びるので、常に幅基準になる）。
 */
function fitAspect(
  containerWidth: number,
  containerHeight: number,
  res: Resolution,
): Resolution {
  if (containerWidth <= 0 || res.width <= 0 || res.height <= 0) {
    return { width: 0, height: 0 };
  }
  const aspect = res.width / res.height;
  const byWidth = { width: containerWidth, height: containerWidth / aspect };
  // clientHeight は整数に丸められるので 1px の誤差は幅基準のままにする（狭幅で縮み続けないように）
  if (containerHeight <= 0 || byWidth.height <= containerHeight + 1) return byWidth;
  return { width: containerHeight * aspect, height: containerHeight };
}

// ---------------------------------------------------------------------------
// エリアボックス（areas）
// ---------------------------------------------------------------------------

interface AreaBoxProps {
  area: MainArea | VisibleArea;
  refId: AreaRef;
  color: string;
  /** ラベルの地色（白文字が読める濃さ）。 */
  ink: string;
  label: string;
  resolution: Resolution;
  preview: Resolution;
  selected: boolean;
  /** 選択がこの 1 件だけか。リサイズハンドルは selected && soleSelection のときだけ出す。 */
  soleSelection: boolean;
  /** タイルに重ねる Lock 画像（locked エリアのみ）。 */
  lock?: LockSprite | null;
  /** キーボード操作の説明要素の id。 */
  describedBy: string;
  onPointerDownArea: (
    e: ReactPointerEvent<HTMLDivElement>,
    refId: AreaRef,
    mode: Mode,
  ) => void;
  onFocusArea: (refId: AreaRef) => void;
  onNudge: (e: ReactKeyboardEvent<HTMLDivElement>, refId: AreaRef) => void;
}

interface TileRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** インスタンスのタイル（エリア左上を原点としたプレビュー px）。描かないときは null。 */
function useAreaTiles(
  area: MainArea | VisibleArea,
  resolution: Resolution,
  preview: Resolution,
): TileRect[] | null {
  return useMemo(() => {
    if (preview.width <= 0 || resolution.width <= 0) return null;
    const cells = instanceCells(area);
    if (!cells || cells.length > MAX_DRAWN_TILES) return null;
    const sx = preview.width / resolution.width;
    const sy = preview.height / resolution.height;
    return cells
      .filter((c) => c.width > 0 && c.height > 0)
      .map((c) => ({
        x: (c.x - area.x) * sx,
        y: (c.y - area.y) * sy,
        w: c.width * sx,
        h: c.height * sy,
      }));
  }, [area, resolution, preview]);
}

function AreaBox({
  area,
  refId,
  color,
  ink,
  label,
  resolution,
  preview,
  selected,
  soleSelection,
  lock,
  describedBy,
  onPointerDownArea,
  onFocusArea,
  onNudge,
}: AreaBoxProps) {
  const { t } = useTranslation();
  // グループリサイズは非対応なので、ハンドルは単独選択のときだけ表示する
  const showHandles = selected && soleSelection;
  const pv = useMemo(
    () => realToPreview(area, { real: resolution, preview }),
    [area, resolution, preview],
  );
  const tiles = useAreaTiles(area, resolution, preview);

  return (
    <div
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      aria-label={t('preview.areaAria', {
        name: label,
        x: area.x,
        y: area.y,
        width: area.width,
        height: area.height,
      })}
      aria-describedby={describedBy}
      className={cn(
        'pointer-events-auto absolute border-2 focus:outline-none focus-visible:outline-solid focus-visible:outline-2 focus-visible:-outline-offset-4 focus-visible:outline-white',
        selected ? 'shadow-md' : 'opacity-90 hover:opacity-100',
      )}
      style={{
        left: pv.x,
        top: pv.y,
        width: pv.width,
        height: pv.height,
        borderColor: color,
        // タイルを描くときは塗らない（padding の溝と余りに背景が透けて見えるように）
        background: tiles
          ? undefined
          : `color-mix(in srgb, ${color} 10%, transparent)`,
        cursor: 'move',
        touchAction: 'none',
      }}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        // 選択の更新（トグル/単独化）とドラッグ開始は親がまとめて判断する
        onPointerDownArea(e, refId, { type: 'move' });
      }}
      onFocus={(e) => {
        // クリックでのフォーカスは pointerdown 側で選択済み（Ctrl+クリックで外した直後に
        // 選び直さないよう、キーボードで来たときだけ選ぶ）
        if (e.currentTarget.matches(':focus-visible')) onFocusArea(refId);
      }}
      onKeyDown={(e) => onNudge(e, refId)}
    >
      {tiles && (
        <svg
          className="pointer-events-none absolute inset-0 overflow-visible"
          width="100%"
          height="100%"
          aria-hidden
        >
          {tiles.map((c, i) => {
            // 番号は右下。左上はエリア名のラベルと Lock 画像（SeedQueue が左上に描く）が使う
            const fontSize = Math.min(20, Math.min(c.w, c.h) * 0.34);
            const inset = Math.max(3, fontSize * 0.3);
            const lockWidth = lock ? Math.min(c.w, c.h * lock.aspect) : 0;
            return (
              <g key={i}>
                <rect
                  x={c.x + 0.5}
                  y={c.y + 0.5}
                  width={Math.max(0, c.w - 1)}
                  height={Math.max(0, c.h - 1)}
                  style={{ fill: color, stroke: color }}
                  fillOpacity={selected ? 0.3 : 0.2}
                  strokeOpacity={0.75}
                />
                {lock && (
                  // SeedQueue の drawLock と同じ: 左上に置き、高さをタイルに合わせて
                  // アスペクト比を保つ。幅がはみ出す分は右を切る。アニメは 1 フレーム目。
                  <svg
                    x={c.x}
                    y={c.y}
                    width={lockWidth}
                    height={c.h}
                    overflow="hidden"
                  >
                    <image
                      href={lock.url}
                      width={c.h * lock.aspect}
                      height={c.h * lock.frames}
                      preserveAspectRatio="none"
                      style={{ imageRendering: 'pixelated' }}
                    />
                  </svg>
                )}
                {Math.min(c.w, c.h) >= MIN_NUMBERED_TILE && (
                  <text
                    x={c.x + c.w - inset}
                    y={c.y + c.h - inset}
                    textAnchor="end"
                    dominantBaseline="text-after-edge"
                    fontSize={fontSize}
                    fontWeight={600}
                    fill="#fff"
                    stroke="rgb(0 0 0 / 0.55)"
                    strokeWidth={Math.max(2, fontSize * 0.14)}
                    paintOrder="stroke"
                    style={{ fontVariantNumeric: 'tabular-nums' }}
                  >
                    {i + 1}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      )}
      <div
        className="pointer-events-none absolute left-1 top-1 rounded px-1.5 py-0.5 text-xs font-semibold text-white shadow-sm"
        style={{ background: ink }}
      >
        {label}
      </div>
      {showHandles &&
        HANDLE_LIST.map((h) => (
          <div
            key={h}
            className={cn(
              'absolute h-2.5 w-2.5 rounded-sm bg-white border-2',
              handleClass[h],
            )}
            style={{ borderColor: color, touchAction: 'none' }}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              e.stopPropagation();
              onPointerDownArea(e, refId, { type: 'resize', handle: h });
            }}
          />
        ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// レイヤボックス（image の fit='manual' / shape の選択中のみ表示）
// ---------------------------------------------------------------------------

interface LayerBoxProps {
  layerId: string;
  /** 操作対象の矩形（実解像度 px）。 */
  transform: AreaCell;
  label: string;
  resolution: Resolution;
  preview: Resolution;
  describedBy: string;
  onPointerDownLayer: (
    e: ReactPointerEvent<HTMLDivElement>,
    layerId: string,
    mode: Mode,
  ) => void;
  onNudge: (e: ReactKeyboardEvent<HTMLDivElement>, refId: AreaRef) => void;
}

function LayerBox({
  layerId,
  transform,
  label,
  resolution,
  preview,
  describedBy,
  onPointerDownLayer,
  onNudge,
}: LayerBoxProps) {
  const { t } = useTranslation();
  const pv = realToPreview(transform, { real: resolution, preview });
  const color = AREA_COLORS.layer.line;

  return (
    <div
      role="group"
      tabIndex={0}
      aria-label={t('preview.areaAria', {
        name: label,
        x: transform.x,
        y: transform.y,
        width: transform.width,
        height: transform.height,
      })}
      aria-describedby={describedBy}
      className="pointer-events-auto absolute border-2 border-dashed focus:outline-none focus-visible:outline-solid focus-visible:outline-2 focus-visible:-outline-offset-4 focus-visible:outline-white"
      onKeyDown={(e) => onNudge(e, { kind: 'layer', layerId })}
      style={{
        left: pv.x,
        top: pv.y,
        width: pv.width,
        height: pv.height,
        borderColor: color,
        background: `${color}10`,
        cursor: 'move',
        touchAction: 'none',
      }}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        onPointerDownLayer(e, layerId, { type: 'move' });
      }}
    >
      {/* エリア名は左上に出るので、レイヤ名は左下に置いて重ならないようにする */}
      <div
        className="pointer-events-none absolute bottom-1 left-1 rounded px-1.5 py-0.5 text-xs font-semibold text-white shadow-sm"
        style={{ background: AREA_COLORS.layer.ink }}
      >
        {label}
      </div>
      {HANDLE_LIST.map((h) => (
        <div
          key={h}
          className={cn(
            'absolute h-2.5 w-2.5 rounded-sm bg-white border-2',
            handleClass[h],
          )}
          style={{ borderColor: color, touchAction: 'none' }}
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            e.stopPropagation();
            onPointerDownLayer(e, layerId, {
              type: 'resize',
              handle: h,
            });
          }}
        />
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// WallPreview 本体
// ---------------------------------------------------------------------------

/**
 * 枠の表示・吸着の対象範囲。layout=エリア、background=レイヤ（図形・手動配置の画像）。
 * 枠の表示（boxMode）と吸着先（snapMode）で共有する。
 */
export type PreviewTarget = 'all' | 'background' | 'layout' | 'none';

/** mode が side（エリア / レイヤ）を対象に含むか。 */
function covers(mode: PreviewTarget, side: 'background' | 'layout'): boolean {
  return mode === 'all' || mode === side;
}

export interface WallPreviewProps {
  /** 枠の表示範囲。隠した枠は操作もできない。 */
  boxMode: PreviewTarget;
  /** ドラッグ時の吸着先。キャンバスの端と中央は none 以外で常に対象。 */
  snapMode: PreviewTarget;
  /** 背景タブを表示中か。false のときレイヤ操作枠は出さない。 */
  backgroundEditing: boolean;
}

/**
 * プレビュー上で位置を持つレイヤ（図形・手動配置の画像）の矩形。それ以外は null。
 * 操作枠・ドラッグ開始位置・スナップ先の判定はすべてこれに揃える。
 * 色・グラデーション・stretch の画像は全面＝キャンバス端と同じ。contain / cover は
 * 描画矩形の計算に画像の実寸が要るため対象外。
 */
/** 自由配置の画像レイヤで「縦横比を保つ」が有効か（ドラッグ中は store を直接読む）。 */
function isAspectLocked(layerId: string): boolean {
  const l = useWallStore
    .getState()
    .wall.background.layers.find((x) => x.id === layerId);
  return l?.type === 'image' && l.fit === 'manual' && !!l.keepAspect;
}

function layerBoxCell(l: BackgroundLayer): AreaCell | null {
  if (l.type === 'shape') return l.transform;
  if (l.type === 'image' && l.fit === 'manual' && l.transform) {
    return l.transform;
  }
  return null;
}

export function WallPreview({
  boxMode,
  snapMode,
  backgroundEditing,
}: WallPreviewProps) {
  const { t } = useTranslation();

  // 限定したスライスのみを購読する（不要な再描画を避ける）
  const background = useWallStore((s) => s.wall.background);
  const resolution = useWallStore((s) => s.wall.resolution);
  const layout = useWallStore((s) => s.wall.layout);
  const selectedLayerId = useWallStore(
    (s) => s.ui.selectedBackgroundLayerId,
  );
  const setMain = useWallStore((s) => s.setMain);
  const setLocked = useWallStore((s) => s.setLocked);
  const updatePreparing = useWallStore((s) => s.updatePreparing);
  const updateBackgroundLayer = useWallStore((s) => s.updateBackgroundLayer);
  const moveAreas = useWallStore((s) => s.moveAreas);

  const containerRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<DragState | null>(null);
  const keyboardHelpId = useId();
  const captionRef = useRef<HTMLParagraphElement>(null);
  const lockSprite = useLockSprite();

  const [preview, setPreview] = useState<Resolution>({ width: 0, height: 0 });

  // 選択集合（1 件以上）。Ctrl/⌘+クリックでトグル、通常クリックで単独選択。
  // 実体は store（ui.selectedAreas）。preparing 削除時の index 詰め直しは
  // removePreparing が削除と同じ set() 内で行う（store 参照）。
  const rawSelected = useWallStore((s) => s.ui.selectedAreas);
  const selectAreas = useWallStore((s) => s.selectAreas);
  // 非表示のエリアを選択から除く。空になったら main に戻す
  // （既存挙動: 空クリックでも main が選択される＝常に何かが選択されている）。
  // ドラッグ中は layout.preparing の identity が毎フレーム変わるため、
  // 何も落ちなかったときは入力の identity をそのまま返して下流の memo を守る。
  const selectedRefs = useMemo<readonly AreaRef[]>(() => {
    const alive = rawSelected.filter((r) => {
      if (r.kind === 'main') return true;
      if (r.kind === 'locked') return layout.locked.show;
      return layout.preparing[r.index]?.show === true;
    });
    if (alive.length === rawSelected.length) return rawSelected;
    return alive.length > 0 ? alive : DEFAULT_AREA_SELECTION;
  }, [rawSelected, layout.locked.show, layout.preparing]);
  const selectedKeys = useMemo(
    () => new Set(selectedRefs.map(areaRefKey)),
    [selectedRefs],
  );

  /** ドラッグ中のオーバーレイ（px 表示・スナップ ヒット線）。null = 操作なし。 */
  const [dragOverlay, setDragOverlay] = useState<{
    cell: AreaCell;
    hitX: number | null;
    hitY: number | null;
  } | null>(null);

  // 選択中の、プレビューで操作できるレイヤ（image の manual 配置 / shape）
  const selectedLayer = useMemo(() => {
    if (!selectedLayerId) return null;
    const l = background.layers.find((x) => x.id === selectedLayerId);
    const cell = l ? layerBoxCell(l) : null;
    return l && cell ? { id: l.id, type: l.type, cell } : null;
  }, [background.layers, selectedLayerId]);

  // ---- コンテナ幅 → preview サイズ ----
  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    // 縮尺の注記はキャンバスの直下に置くので、その分を高さから引く
    const measure = () =>
      setPreview(
        fitAspect(
          el.clientWidth,
          el.clientHeight - (captionRef.current?.offsetHeight ?? 0),
          resolution,
        ),
      );
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [resolution]);

  // ---- スナップ候補（キャンバス端＋他エリア＋他レイヤ） ----
  // 移動中の対象（複数選択なら選択中の全エリア、レイヤならそのレイヤ）を候補から除く。
  // 吸着先は snapMode で絞り、さらに boxMode で枠を隠している側は除く（見えない線に
  // 吸い付かないように）。レイヤ側の判定はタブではなく boxMode だけで行う。レイアウト
  // タブでもレイヤ自体は描画されていて、エリアを図形の枠に揃える用途があるため。
  // getStartCell と同じく購読 state のクロージャではなく store を直接読む
  // （ドラッグ開始直後の blur コミット後に作り直したとき最新値を使うため）。
  const buildSnapCandidates = useCallback(
    (excludeKeys: ReadonlySet<string>): { xs: number[]; ys: number[] } => {
      const xs: number[] = [];
      const ys: number[] = [];
      if (snapMode === 'none') return { xs, ys };
      const wall = useWallStore.getState().wall;
      const res = wall.resolution;
      const lay = wall.layout;
      xs.push(0, res.width / 2, res.width);
      ys.push(0, res.height / 2, res.height);
      const addCell = (c: AreaCell) => {
        xs.push(c.x, c.x + c.width / 2, c.x + c.width);
        ys.push(c.y, c.y + c.height / 2, c.y + c.height);
      };
      const snapToAreas = covers(snapMode, 'layout') && covers(boxMode, 'layout');
      const snapToLayers =
        covers(snapMode, 'background') && covers(boxMode, 'background');
      if (snapToAreas) {
        if (!excludeKeys.has(MAIN_KEY)) addCell(lay.main);
        if (!excludeKeys.has(LOCKED_KEY) && lay.locked.show)
          addCell(lay.locked);
        lay.preparing.forEach((p, i) => {
          if (excludeKeys.has(areaRefKey({ kind: 'preparing', index: i })))
            return;
          if (!p.show) return;
          addCell(p);
        });
      }
      if (snapToLayers) {
        for (const l of wall.background.layers) {
          if (excludeKeys.has(areaRefKey({ kind: 'layer', layerId: l.id })))
            continue;
          // 非表示のレイヤは見えないので吸着先にしない
          const cell = l.visible ? layerBoxCell(l) : null;
          if (cell) addCell(cell);
        }
      }
      return { xs, ys };
    },
    [snapMode, boxMode],
  );

  // ---- 開始セルの取得 ----
  // 購読 state のクロージャではなく store を直接読む。イベントハンドラ内では
  // React の再レンダーを待たず常に最新の state を基準にするため。
  const getStartCell = useCallback((refId: AreaRef): AreaCell | null => {
    const wall = useWallStore.getState().wall;
    switch (refId.kind) {
      case 'main':
        return wall.layout.main;
      case 'locked':
        return wall.layout.locked;
      case 'preparing':
        return wall.layout.preparing[refId.index] ?? null;
      case 'layer': {
        const l = wall.background.layers.find((x) => x.id === refId.layerId);
        return l ? layerBoxCell(l) : null;
      }
    }
  }, []);

  // ---- 反映 ----
  const dispatchCell = useCallback(
    (refId: AreaRef, cell: AreaCell) => {
      switch (refId.kind) {
        case 'main':
          setMain(cell);
          break;
        case 'locked':
          setLocked(cell);
          break;
        case 'preparing':
          updatePreparing(refId.index, cell);
          break;
        case 'layer': {
          // patch の判別子はレイヤ種別に合わせる（不一致は store が無視する）
          const l = useWallStore
            .getState()
            .wall.background.layers.find((x) => x.id === refId.layerId);
          if (l?.type !== 'image' && l?.type !== 'shape') break;
          updateBackgroundLayer(refId.layerId, {
            type: l.type,
            transform: floorCell(cell),
          });
          break;
        }
      }
    },
    [setMain, setLocked, updatePreparing, updateBackgroundLayer],
  );

  // ---- pointer handlers ----

  /**
   * items からドラッグ中不変の派生値（外接矩形・メンバー最大座標・スナップ候補）を
   * 再計算して drag に書き込む。開始時と startCellRefreshed の読み直し後に呼ぶ。
   */
  const initDragDerived = useCallback(
    (
      items: DragItem[],
    ): Pick<DragState, 'bbox0' | 'maxStartX' | 'maxStartY' | 'cand'> => {
      const cells = items.map((i) => i.startCell);
      const bbox0 = boundingBox(cells);
      let maxStartX = -Infinity;
      let maxStartY = -Infinity;
      for (const c of cells) {
        maxStartX = Math.max(maxStartX, c.x);
        maxStartY = Math.max(maxStartY, c.y);
      }
      return {
        bbox0,
        maxStartX,
        maxStartY,
        cand: buildSnapCandidates(new Set(items.map((i) => areaRefKey(i.ref)))),
      };
    },
    [buildSnapCandidates],
  );

  /** ドラッグを開始する。move では items が選択中の全エリア、それ以外は 1 件。 */
  const startDrag = useCallback(
    (
      e: ReactPointerEvent<HTMLDivElement>,
      refs: readonly AreaRef[],
      mode: Mode,
      pressedRef: AreaRef | null = null,
    ) => {
      if (preview.width === 0 || preview.height === 0) return;
      const items: DragItem[] = [];
      for (const ref of refs) {
        const startCell = getStartCell(ref);
        if (startCell) items.push({ ref, startCell });
      }
      if (items.length === 0) return;
      dragRef.current = {
        mode,
        items,
        pressedRef,
        moved: false,
        ...initDragDerived(items),
        startClientX: e.clientX,
        startClientY: e.clientY,
        startCellRefreshed: false,
        pxToRealX: resolution.width / preview.width,
        pxToRealY: resolution.height / preview.height,
        lastCell: null,
        lastHitX: null,
        lastHitY: null,
      };
      setDragOverlay({
        cell: dragRef.current.bbox0,
        hitX: null,
        hitY: null,
      });
      e.currentTarget.setPointerCapture(e.pointerId);
    },
    [preview, resolution, getStartCell, initDragDerived],
  );

  const onPointerDownArea = useCallback(
    (
      e: ReactPointerEvent<HTMLDivElement>,
      refId: AreaRef,
      mode: Mode,
    ) => {
      if (mode.type === 'resize') {
        // ハンドルは単独選択のときしか表示されないが、防御的に単独化しておく
        if (refId.kind !== 'layer') selectAreas([refId]);
        startDrag(e, [refId], mode);
        return;
      }
      const key = areaRefKey(refId);
      if (e.ctrlKey || e.metaKey) {
        // トグルのみ（このジェスチャではドラッグを開始しない）。
        // Shift は「ドラッグ中のスナップ無効」に割当済みなのでトグルには使わない。
        // Shift+pointerdown をトグルにすると、ヒントに書かれた
        // 「Shift を押しながらドラッグ＝スナップなし移動」が開始できなくなる。
        if (refId.kind !== 'layer') {
          selectAreas(
            selectedKeys.has(key)
              ? areaTargets(selectedRefs).filter(
                  (r) => areaRefKey(r) !== key,
                )
              : [...areaTargets(selectedRefs), refId],
          );
        }
        return;
      }
      if (selectedKeys.has(key)) {
        // 選択済みメンバーの通常ドラッグ → 選択全体をまとめて移動。
        // 閾値を超えず離された「クリック」なら pressedRef の単独選択へ縮退する。
        startDrag(e, selectedRefs, mode, refId);
      } else {
        if (refId.kind !== 'layer') selectAreas([refId]);
        startDrag(e, [refId], mode);
      }
    },
    [selectedKeys, selectedRefs, selectAreas, startDrag],
  );

  const onPointerDownLayer = useCallback(
    (
      e: ReactPointerEvent<HTMLDivElement>,
      layerId: string,
      mode: Mode,
    ) => {
      // レイヤは複数選択の対象外（常に単独ドラッグ）
      startDrag(e, [{ kind: 'layer', layerId }], mode);
    },
    [startDrag],
  );

  const onPointerMove = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag) return;
      if (!drag.startCellRefreshed) {
        // DragState.startCellRefreshed のコメント参照（blur コミット後の値で基準を取り直す）。
        // blur コミットはどのエリアの値も変えうるので、派生値（bbox0/候補）も作り直す。
        drag.startCellRefreshed = true;
        drag.items = drag.items.flatMap((item) => {
          const fresh = getStartCell(item.ref);
          return fresh ? [{ ref: item.ref, startCell: fresh }] : [];
        });
        if (drag.items.length === 0) {
          dragRef.current = null;
          setDragOverlay(null);
          return;
        }
        Object.assign(drag, initDragDerived(drag.items));
      }
      const dxCss = e.clientX - drag.startClientX;
      const dyCss = e.clientY - drag.startClientY;
      const dxReal = dxCss * drag.pxToRealX;
      const dyReal = dyCss * drag.pxToRealY;
      const thX = SNAP_PX_PREVIEW * drag.pxToRealX;
      const thY = SNAP_PX_PREVIEW * drag.pxToRealY;

      if (drag.mode.type === 'resize') {
        // リサイズは常に単独（ハンドルは単独選択時のみ表示）
        const item = drag.items[0];
        let nextCell = applyResize(
          item.startCell,
          drag.mode.handle,
          dxReal,
          dyReal,
        );
        let hitX: number | null = null;
        let hitY: number | null = null;
        if (!e.shiftKey) {
          const result = snapResize(
            nextCell,
            drag.mode.handle,
            drag.cand,
            thX,
            thY,
          );
          nextCell = result.cell;
          hitX = result.hitX;
          hitY = result.hitY;
        }
        if (item.ref.kind === 'layer' && isAspectLocked(item.ref.layerId)) {
          const kept = keepAspect(nextCell, item.startCell, drag.mode.handle);
          // 比率合わせで動いた軸はスナップ位置から外れるので指示線を消す
          if (kept.width !== nextCell.width || kept.x !== nextCell.x) hitX = null;
          if (kept.height !== nextCell.height || kept.y !== nextCell.y) hitY = null;
          nextCell = kept;
        }
        const nextFloored = floorCell(nextCell);
        if (!rememberDragResult(drag, nextFloored, hitX, hitY)) return;
        dispatchCell(item.ref, nextFloored);
        setDragOverlay({ cell: nextFloored, hitX, hitY });
        return;
      }

      // ---- move（1..N 件） ----
      // スナップ・指示線・オーバーレイは選択全体の外接矩形（bbox0）で判定する。
      // 開始セルは整数（store が floor 済み）なので bbox0 も整数。移動量を
      // 「floor した外接矩形の変位」として整数化してから各エリアへ同量だけ足すことで、
      // グループ内の相対位置が 1px も崩れない剛体移動になる。
      // 複数選択では閾値を超えるまで store に反映しない。超えずに離されたら
      // 「クリック」として onPointerUp が pressedRef の単独選択へ縮退させる。
      if (
        drag.items.length > 1 &&
        !drag.moved &&
        Math.abs(dxCss) < GROUP_DRAG_START_THRESHOLD_CSS &&
        Math.abs(dyCss) < GROUP_DRAG_START_THRESHOLD_CSS
      ) {
        return;
      }
      drag.moved = true;

      const bbox0 = drag.bbox0;
      let movedBox: AreaCell = {
        ...bbox0,
        x: bbox0.x + dxReal,
        y: bbox0.y + dyReal,
      };
      let hitX: number | null = null;
      let hitY: number | null = null;
      if (!e.shiftKey) {
        const result = snapMove(movedBox, drag.cand, thX, thY);
        movedBox = result.cell;
        hitX = result.hitX;
        hitY = result.hitY;
      }

      // 移動量の整数化。さらに全メンバーが座標クランプ（±MAX_DIMENSION）の内側に
      // 収まるよう移動量自体を制限する。制限せずに store 側で各メンバーが独立に
      // クランプされると、境界に触れたメンバーだけ止まりグループが変形してしまう。
      const flooredBox = floorCell(movedBox);
      const rawDx = flooredBox.x - bbox0.x;
      const rawDy = flooredBox.y - bbox0.y;
      const intDx = Math.max(
        MIN_COORDINATE - bbox0.x,
        Math.min(rawDx, MAX_DIMENSION - drag.maxStartX),
      );
      const intDy = Math.max(
        MIN_COORDINATE - bbox0.y,
        Math.min(rawDy, MAX_DIMENSION - drag.maxStartY),
      );
      // クランプで移動量が変わった軸は、スナップ位置に居ないので指示線を消す
      if (intDx !== rawDx) hitX = null;
      if (intDy !== rawDy) hitY = null;

      // オーバーレイと dedupe は bbox0 の寸法をそのまま使う（floorCell の width
      // クランプ（上限 MAX_DIMENSION）で、広い選択の寸法表示が誤らないように）。
      const finalBox: AreaCell = {
        x: bbox0.x + intDx,
        y: bbox0.y + intDy,
        width: bbox0.width,
        height: bbox0.height,
      };
      if (!rememberDragResult(drag, finalBox, hitX, hitY)) return;

      // layer は選択に入らないので単独ドラッグでしか来ない。それ以外は
      // 件数に関わらず moveAreas（1 回の set()）でまとめて反映する。
      const soloLayer =
        drag.items.length === 1 && drag.items[0].ref.kind === 'layer'
          ? drag.items[0]
          : null;
      if (soloLayer) {
        dispatchCell(soloLayer.ref, {
          ...soloLayer.startCell,
          x: soloLayer.startCell.x + intDx,
          y: soloLayer.startCell.y + intDy,
        });
      } else {
        moveAreas(
          drag.items.flatMap((item): AreaMove[] =>
            item.ref.kind === 'layer'
              ? []
              : [
                  {
                    ...item.ref,
                    x: item.startCell.x + intDx,
                    y: item.startCell.y + intDy,
                  },
                ],
          ),
        );
      }
      setDragOverlay({ cell: finalBox, hitX, hitY });
    },
    [dispatchCell, moveAreas, getStartCell, initDragDerived],
  );

  const onPointerUp = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    // 複数選択のメンバーを「クリック」（閾値未満で離した）→ そのエリアの単独選択へ。
    // 旧実装の「pointerdown したエリアが必ず単独選択になる」を、グループ移動と
    // 両立する形（move が始まらなかったときだけ）で復元する。
    // pressedRef は複数選択の move でしか渡されないので、mode/件数の再検査は不要
    if (drag.pressedRef && !drag.moved && drag.pressedRef.kind !== 'layer') {
      selectAreas([drag.pressedRef]);
    }
    dragRef.current = null;
    setDragOverlay(null);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  }, [selectAreas]);

  // ---- キーボード（フォーカスで選択、矢印キーで移動） ----

  const nudgeTimerRef = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(nudgeTimerRef.current), []);

  const onFocusArea = useCallback(
    (refId: AreaRef) => {
      if (refId.kind === 'layer') return;
      if (!selectedKeys.has(areaRefKey(refId))) selectAreas([refId]);
    },
    [selectedKeys, selectAreas],
  );

  const onNudge = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>, refId: AreaRef) => {
      const dir = NUDGE_KEYS[e.key];
      if (!dir || e.ctrlKey || e.metaKey || e.altKey || dragRef.current) return;
      e.preventDefault();
      const step = e.shiftKey ? NUDGE_STEP_LARGE : NUDGE_STEP;
      // 選択中のエリアならまとめて動かす（ドラッグと同じ）。レイヤは単独。
      const refs: AreaRef[] =
        refId.kind !== 'layer' && selectedKeys.has(areaRefKey(refId))
          ? [...selectedRefs]
          : [refId];
      const items = refs.flatMap((ref) => {
        const cell = getStartCell(ref);
        return cell ? [{ ref, cell }] : [];
      });
      if (items.length === 0) return;
      // ドラッグと同じく、移動量を座標の範囲内に収めて相対位置を崩さない
      const xs = items.map((i) => i.cell.x);
      const ys = items.map((i) => i.cell.y);
      const dx = Math.max(
        MIN_COORDINATE - Math.min(...xs),
        Math.min(dir[0] * step, MAX_DIMENSION - Math.max(...xs)),
      );
      const dy = Math.max(
        MIN_COORDINATE - Math.min(...ys),
        Math.min(dir[1] * step, MAX_DIMENSION - Math.max(...ys)),
      );
      if (dx === 0 && dy === 0) return;
      const moved = items.map(({ ref, cell }) => ({
        ref,
        cell: { ...cell, x: cell.x + dx, y: cell.y + dy },
      }));
      const layerItem = moved.find((m) => m.ref.kind === 'layer');
      if (layerItem) {
        dispatchCell(layerItem.ref, layerItem.cell);
      } else {
        moveAreas(
          moved.flatMap(({ ref, cell }): AreaMove[] =>
            ref.kind === 'layer' ? [] : [{ ...ref, x: cell.x, y: cell.y }],
          ),
        );
      }
      setDragOverlay({
        cell: boundingBox(moved.map((m) => m.cell)),
        hitX: null,
        hitY: null,
      });
      window.clearTimeout(nudgeTimerRef.current);
      nudgeTimerRef.current = window.setTimeout(() => {
        if (!dragRef.current) setDragOverlay(null);
      }, NUDGE_OVERLAY_MS);
    },
    [selectedKeys, selectedRefs, getStartCell, dispatchCell, moveAreas],
  );

  // ---- 描画用補助 ----

  const visiblePreparing = layout.preparing
    .map((p, index) => ({ p, index }))
    .filter(({ p }) => p.show);

  const soleSelection = selectedRefs.length === 1;
  const showAreas = covers(boxMode, 'layout');
  const showLayerBox = backgroundEditing && covers(boxMode, 'background');

  // ドラッグオーバーレイ位置（プレビュー px）
  const overlayPv = useMemo(() => {
    if (!dragOverlay) return null;
    return realToPreview(dragOverlay.cell, {
      real: resolution,
      preview,
    });
  }, [dragOverlay, resolution, preview]);

  // スナップヒット線（プレビュー px）
  const hitLineX = useMemo(() => {
    if (!dragOverlay || dragOverlay.hitX === null) return null;
    return (dragOverlay.hitX / resolution.width) * preview.width;
  }, [dragOverlay, resolution.width, preview.width]);
  const hitLineY = useMemo(() => {
    if (!dragOverlay || dragOverlay.hitY === null) return null;
    return (dragOverlay.hitY / resolution.height) * preview.height;
  }, [dragOverlay, resolution.height, preview.height]);

  const areaBoxCommon = {
    resolution,
    preview,
    soleSelection,
    describedBy: keyboardHelpId,
    onPointerDownArea,
    onFocusArea,
    onNudge,
  };

  return (
    <div className="flex w-full flex-col md:min-h-0 md:flex-1">
      {/* 寸法を測る入れ物。md 以上では列の残り高さいっぱいに広がり、キャンバスはその中に収まる */}
      <div
        ref={containerRef}
        className="flex w-full flex-col items-center md:min-h-48 md:flex-1"
      >
        {/* キャンバス。枠は外側に描く（ring）ので、内側がちょうどプレビュー px になる
            （border にすると内側が 2px 狭まり、右端・下端に接するエリアの枠線が切れる）。
            画面そのものを表すので角は丸めない（エリアの角が削れないように）。 */}
        <div
          className="relative bg-muted ring-1 ring-border-strong select-none"
          style={{ width: preview.width, height: preview.height }}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onPointerDown={(e) => {
            // 空クリックで main の単独選択に戻す（Ctrl/⌘ 中はトグル操作の
            // 空振りとして選択を維持する。Shift はスナップ無効用なので対象外）
            if (e.target === e.currentTarget && !e.ctrlKey && !e.metaKey) {
              selectAreas(DEFAULT_AREA_SELECTION);
            }
          }}
        >
          {/* 背景はキャンバスの範囲で切る */}
          <div className="pointer-events-none absolute inset-0 overflow-hidden">
            <BackgroundCanvas
              background={background}
              resolution={resolution}
              preview={preview}
            />
          </div>

          {/* エリア・レイヤ枠・ハンドル・吸着線は、キャンバスより一回り（8px）大きく切る。
              端に接するエリアのハンドル（辺の外へ半分出る）や影が欠けないようにしつつ、
              画面外に置いたエリアは 8px で止める。クリックは中の枠だけが受け取り、
              何もない所のクリックはキャンバス自体に届く（選択解除の判定）。 */}
          <div className="pointer-events-none absolute -inset-2 overflow-hidden">
            <div className="absolute inset-2">
              {showAreas && (
                <>
                  <AreaBox
                    {...areaBoxCommon}
                    area={layout.main}
                    refId={MAIN_REF}
                    color={AREA_COLORS.main.line}
                    ink={AREA_COLORS.main.ink}
                    label={t('areas.main')}
                    selected={selectedKeys.has(MAIN_KEY)}
                  />
                  {layout.locked.show && (
                    <AreaBox
                      {...areaBoxCommon}
                      area={layout.locked}
                      refId={LOCKED_REF}
                      color={AREA_COLORS.locked.line}
                      ink={AREA_COLORS.locked.ink}
                      label={t('areas.locked')}
                      selected={selectedKeys.has(LOCKED_KEY)}
                      lock={lockSprite}
                    />
                  )}
                  {visiblePreparing.map(({ p, index }) => {
                    const ref: AreaRef = { kind: 'preparing', index };
                    return (
                      <AreaBox
                        {...areaBoxCommon}
                        key={index}
                        area={p}
                        refId={ref}
                        color={AREA_COLORS.preparing.line}
                        ink={AREA_COLORS.preparing.ink}
                        label={t('areas.preparing', { n: index + 1 })}
                        selected={selectedKeys.has(areaRefKey(ref))}
                      />
                    );
                  })}
                </>
              )}

              {/* レイヤ操作枠（image の fit=manual / shape）。レイヤ選択中は操作対象なので
                  エリアより手前に置く（main が全面を覆う既定レイアウトでも掴めるように）。 */}
              {showLayerBox && selectedLayer && (
                <LayerBox
                  layerId={selectedLayer.id}
                  transform={selectedLayer.cell}
                  label={t(`background.type.${selectedLayer.type}`)}
                  resolution={resolution}
                  preview={preview}
                  describedBy={keyboardHelpId}
                  onPointerDownLayer={onPointerDownLayer}
                  onNudge={onNudge}
                />
              )}

              {/* スナップヒット線。位置に線の中心を合わせ、キャンバスの右端・下端でも見えるようにする */}
              {hitLineX !== null && (
                <div
                  className="pointer-events-none absolute top-0 bottom-0 w-px -translate-x-1/2 bg-pink-500"
                  style={{ left: hitLineX }}
                />
              )}
              {hitLineY !== null && (
                <div
                  className="pointer-events-none absolute left-0 right-0 h-px -translate-y-1/2 bg-pink-500"
                  style={{ top: hitLineY }}
                />
              )}

              {/* ドラッグ中の px オーバーレイ */}
              {dragOverlay && overlayPv && (
                <div
                  className="pointer-events-none absolute z-10 rounded bg-slate-900/85 px-1.5 py-0.5 text-xs font-mono text-white shadow"
                  style={{
                    left: Math.max(0, Math.min(overlayPv.x, preview.width - 130)),
                    top: Math.max(0, overlayPv.y - 22),
                  }}
                >
                  {Math.floor(dragOverlay.cell.x)}, {Math.floor(dragOverlay.cell.y)}{' '}
                  / {Math.floor(dragOverlay.cell.width)}×
                  {Math.floor(dragOverlay.cell.height)}
                </div>
              )}
            </div>
          </div>
        </div>
        <p
          ref={captionRef}
          className="w-full pt-2 text-xs text-fg-subtle"
          style={{ maxWidth: preview.width || undefined }}
        >
          {t('preview.scale', {
            realWidth: resolution.width,
            realHeight: resolution.height,
            previewWidth: Math.round(preview.width),
            previewHeight: Math.round(preview.height),
          })}{' '}
          ·{' '}
          <span className="text-fg-subtle opacity-80">
            {t('preview.snapHint')}
          </span>
        </p>
      </div>
      <p id={keyboardHelpId} className="sr-only">
        {t('preview.keyboardHelp')}
      </p>
    </div>
  );
}
