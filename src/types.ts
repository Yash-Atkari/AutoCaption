export interface CaptionSegment {
  id: string;
  start: number;
  end: number;
  text: string;
}

export interface VideoMeta {
  width: number;
  height: number;
  duration: number;
}

export interface CaptionOptions {
  sizeScale: number;
  verticalPosition: number;
  horizontalOffset: number;
}
