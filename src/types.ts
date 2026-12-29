// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

export interface DeepSeekErrorDetail {
  message?: string;
  type?: string;
  param?: string | null;
  code?: string | null;
}

export interface DeepSeekErrorEnvelope {
  error: DeepSeekErrorDetail;
}

export interface ModelEffortInfo {
  supported_levels: string[];
  default_level?: string;
}

export interface AnthropicMessagesCapabilities {
  system_prompt_update: 'leading-only' | 'in-history' | string;
  tool_update: 'leading-only' | 'addition-only' | string;
}

export interface ModelApiCapabilities {
  anthropic_messages?: AnthropicMessagesCapabilities;
  [key: string]: unknown;
}

export interface ModelInfo {
  id: string;
  object: string;
  owned_by: string;
  name?: string;
  context_window?: number;
  max_output_tokens?: number;
  input_modalities?: string[];
  output_modalities?: string[];
  effort?: ModelEffortInfo;
  api_capabilities?: ModelApiCapabilities;
  [key: string]: unknown;
}

export interface ModelsResponse {
  object: string;
  data: ModelInfo[];
  [key: string]: unknown;
}

export interface BalanceInfo {
  currency: string;
  total_balance: string;
  granted_balance: string;
  topped_up_balance: string;
  [key: string]: unknown;
}

export interface UserBalanceResponse {
  is_available: boolean;
  balance_infos: BalanceInfo[];
  [key: string]: unknown;
}

export type SearchType = 'text' | 'text_to_image' | 'image_to_image';

export interface SearchImageRegion {
  x_min?: number;
  y_min?: number;
  x_max?: number;
  y_max?: number;
}

export interface SearchImageInput {
  url?: string;
  base64?: string;
  region?: SearchImageRegion;
}

export interface SearchRequest {
  type: SearchType;
  query?: string;
  image?: SearchImageInput;
  count?: number;
  ori_question?: string | null;
  localization?: string;
  need_content?: boolean;
}

export interface SearchContentTextSegment {
  type: 'text';
  text: string;
}

export interface SearchContentImageSegment {
  type: 'image';
  img_url: string;
  img_alt: string;
}

export type SearchContentSegment = SearchContentTextSegment | SearchContentImageSegment;

export interface SearchResultImage {
  originurl?: string;
  image_alt: string;
  url: string | null;
  thumbnail_url: string | null;
  [key: string]: unknown;
}

export interface SearchResultItem {
  rerank_score: number;
  title: string;
  url: string;
  snippet: string;
  summary: string;
  content: string | SearchContentSegment[];
  site_name: string | null;
  site_icon: string | null;
  date: string | null;
  authority: number;
  image?: SearchResultImage;
  [key: string]: unknown;
}

export interface SearchResponse {
  type: SearchType;
  results: SearchResultItem[];
  [key: string]: unknown;
}

export interface FetchResponse {
  title: string;
  content: string;
  [key: string]: unknown;
}

export type OcrPurpose = 'text_recognition' | 'rich_layout_recognition';

export interface OcrPage {
  index: number;
  text: string;
  finish_reason: 'stop' | 'length' | string;
  [key: string]: unknown;
}

export interface OcrUsage {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  [key: string]: unknown;
}

export interface OcrResponse {
  id: string;
  object: string;
  created: number;
  purpose: OcrPurpose;
  page_count: number;
  pages: OcrPage[];
  usage: OcrUsage;
  [key: string]: unknown;
}

export type TtsVoiceId = 'stella' | 'tide';
export type TtsFormat = 'wav' | 'pcm';
export type TtsReturnAudioMode = 'auto' | 'always' | 'never';

export interface TtsResultMetadata {
  output_path: string;
  format: TtsFormat;
  mime_type: 'audio/wav' | 'audio/pcm';
  voice_id: TtsVoiceId;
  filter_markdown: boolean;
  byte_length: number;
  audio_included: boolean;
  billed_char_estimate: number;
  note?: string;
}

export interface AsrResponse {
  request_id: string;
  text: string;
  duration_ms: number;
  [key: string]: unknown;
}

export type FilePurpose = 'user_data' | 'text_recognition' | 'rich_layout_recognition';

export interface FileObject {
  id: string;
  object: string;
  bytes: number;
  created_at: number;
  filename: string;
  purpose: FilePurpose | string;
  expires_at?: number;
  [key: string]: unknown;
}

export interface FileListResponse {
  object: string;
  data: FileObject[];
  first_id?: string | null;
  last_id?: string | null;
  has_more: boolean;
  [key: string]: unknown;
}

export interface FileDeleteResponse {
  id: string;
  object: string;
  deleted: boolean;
  [key: string]: unknown;
}
