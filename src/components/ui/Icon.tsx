"use client";

import type { CSSProperties } from "react";
import {
  AlertCircle,
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ChevronsUpDown,
  Circle,
  Code2,
  Columns2,
  Command,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FileDiff,
  Folder,
  FolderOpen,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  HelpCircle,
  History,
  Link,
  Link2Off,
  Lock,
  MonitorSmartphone,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Rows2,
  Search,
  Settings,
  Square,
  Terminal,
  Trash2,
  Wrench,
  X,
  type LucideIcon,
} from "lucide-react";

const ICON_MAP: Record<string, LucideIcon> = {
  // Material Symbols mappings
  settings: Settings,
  arrow_back: ArrowLeft,
  check_circle: CheckCircle2,
  error: AlertCircle,
  close: X,
  help: HelpCircle,
  open_in_new: ExternalLink,
  devices: MonitorSmartphone,
  terminal: Terminal,
  code: Code2,
  folder: Folder,
  folder_open: FolderOpen,
  check: Check,
  refresh: RefreshCw,
  sync: RefreshCw,
  download: Download,
  build: Wrench,
  handyman: Wrench,
  construction: Wrench,
  expand_more: ChevronDown,
  keyboard_arrow_down: ChevronDown,
  expand_less: ChevronUp,
  unfold_more: ChevronsUpDown,
  history: History,
  commit: GitCommitHorizontal,
  call_split: GitBranch,
  fork_right: GitBranch,
  merge: GitMerge,
  search: Search,
  radio_button_unchecked: Circle,
  link: Link,
  link_off: Link2Off,

  // Lucide semantic names
  "alert-triangle": AlertTriangle,
  "chevron-right": ChevronRight,
  "chevron-down": ChevronDown,
  "chevron-up": ChevronUp,
  "columns-2": Columns2,
  "rows-2": Rows2,
  command: Command,
  copy: Copy,
  eye: Eye,
  "file-diff": FileDiff,
  "git-branch": GitBranch,
  "git-commit": GitCommitHorizontal,
  "git-merge": GitMerge,
  lock: Lock,
  arrow_downward: ArrowDown,
  arrow_upward: ArrowUp,
  "chevron-left": ChevronLeft,
  play: Play,
  plus: Plus,
  "rotate-ccw": RotateCcw,
  square: Square,
  trash: Trash2,
};

export interface IconProps {
  name: string;
  size?: number;
  className?: string;
  style?: CSSProperties;
  strokeWidth?: number;
  "aria-hidden"?: boolean;
}

/** Offline SVG icon wrapper backed by lucide-react. */
export default function Icon({
  name,
  size = 16,
  className,
  style,
  strokeWidth = 2,
  "aria-hidden": ariaHidden = true,
}: IconProps) {
  const Component = ICON_MAP[name] ?? AlertCircle;
  const resolvedSize =
    typeof style?.fontSize === "string"
      ? parseInt(style.fontSize, 10) || size
      : typeof style?.fontSize === "number"
        ? style.fontSize
        : size;

  return (
    <Component
      size={resolvedSize}
      strokeWidth={strokeWidth}
      className={className}
      style={{ flexShrink: 0, ...style }}
      aria-hidden={ariaHidden}
    />
  );
}

export { Icon };
