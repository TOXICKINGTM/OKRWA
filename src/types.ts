export interface Batch {
  id: number | string;
  oldId?: string;
  slug?: string;
  title: string;
  thumbnail: string;
  category?: string;
  tags?: string[];
  tag?: string;
  access?: string;
  priceLabel?: string;
  validityLabel?: string;
  summary?: string;
  hasDemo?: boolean;
  isFree?: boolean;
}

export interface RwaCategory {
  id: string;
  title: string;
  tint?: string;
  courseCount?: number;
}

export interface UserSession {
  sessionId: string;
  userId: string;
  mobile: string;
  email?: string;
  firstName?: string;
  syncedAt?: string;
}

export type MaterialType = 'FOLDER' | 'VIDEO' | 'PDF' | 'NOTES' | 'TEST' | string;

export interface AttachedPdf {
  id: string;
  title: string;
  pdf_link: string;
  sizeBytes?: number;
}

export interface ContentItem {
  id: string;
  parent_id?: string;
  Title?: string;
  title?: string;
  material_type: MaterialType;
  type?: MaterialType;
  thumbnail?: string;
  description?: string;
  event_date?: string;
  date_and_time?: string;
  duration?: string;
  duration_in_secs?: string;
  file_link?: string;
  pdf_link?: string;
  pdf_link2?: string;
  download_link?: string;
  class_pdfs?: AttachedPdf[];
  teacherName?: string;
  sizeBytes?: number;
  course_id?: string;
  live_status?: number | string;
  locked?: boolean;
  has_video?: boolean;
  videos_count?: string | number;
  files_count?: string | number;
  tests_count?: string | number;
  videoUrl?: string;
  subject?: string;
  order?: number;
}

export interface FirestoreBatchIndexItem {
  id: string;
  name: string;
  thumbnail: string;
  category: string;
  isFree?: boolean;
}

export interface FirestoreBatchDetail {
  id: string;
  name: string;
  description: string;
  thumbnail: string;
  category: string;
  isFree: boolean;
  createdAt?: string;
}

export interface FirestoreLectureItem {
  id: string;
  title: string;
  videoUrl: string;
  subject: string;
  order: number;
  createdAt?: string;
}

export type DetectedVideoType = 'youtube' | 'hls' | 'mp4' | 'iframe' | 'pdf' | 'unknown';

export interface VideoQuality {
  quality: string;
  url: string;
  height?: number;
  type?: DetectedVideoType;
  player_url?: string;
}

export interface VideoDetails {
  success?: boolean;
  video_id: string;
  course_id: string;
  title: string;
  thumbnail?: string;
  video_type?: DetectedVideoType;
  pdf_only?: boolean;
  decoded_video_link?: string;
  file_link?: string;
  player_url?: string;
  qualities?: VideoQuality[];
  decoded_pdf_link?: string | null;
  class_pdfs?: AttachedPdf[];
  source?: string;
  status?: number;
  reason?: string;
  error?: string;
}

export interface BreadcrumbItem {
  id: string;
  title: string;
}

export interface CourseTestItem {
  id: string;
  title: string;
  questions: number;
  marks: number;
  durationMins: number;
  classTitle?: string;
  classId?: string;
}

export interface CourseExtrasResponse {
  live: ContentItem[];
  recent: ContentItem[];
  tests: CourseTestItem[];
}
