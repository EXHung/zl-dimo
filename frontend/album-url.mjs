// The Google Drive folder that holds a hotel's photos, checked the way DIMO checks gdrive_album_url (contract v3):
// https://drive.google.com/drive/folders/<id> or …/drive/u/<n>/folders/<id>, where <id> is 10–200 of A-Z a-z 0-9 _ -,
// at most 4000 characters. Only the resourcekey parameter is kept. Used by the dashboard form and by the push, so a
// link is refused before it leaves the tool. No Node imports: the browser loads this file as it is.
export const ALBUM_URL_MAX = 4000;
const folderId = /^[A-Za-z0-9_-]{10,200}$/u;

export const albumIssueLabels = {
  album_url_invalid: 'Link không hợp lệ (cần bắt đầu bằng https://)',
  album_url_too_long: 'Link dài quá 4000 ký tự',
  album_url_short_link: 'Link rút gọn không được nhận; mở link rồi chép link thư mục Drive đầy đủ',
  album_url_file: 'Đây là link một tệp, không phải thư mục Drive',
  album_url_docs: 'Đây là link Google Docs, không phải thư mục Drive',
  album_url_photos: 'Đây là link Google Photos, không phải thư mục Drive',
  album_url_not_drive: 'Không phải link Google Drive',
  album_url_not_supported: 'Chỉ hỗ trợ link thư mục Google Drive hoặc SharePoint công khai',
  album_url_not_folder: 'Link Drive này không trỏ tới một thư mục',
};

const sharepointHost = /^[a-z0-9-]+\.sharepoint\.com$/u;
const sharepointFolderShare = /^\/:f:\/[a-z]\/.+$/iu;
const sharepointFileShare = /^\/:[ibwxpvu]:\//iu;
const sharepointParams = ['e', 'id', 'csf', 'web'];

// Returns { url, folderId, resourceKey } for a folder link, or { issue } with a code from albumIssueLabels.
export function parseAlbumUrl(value) {
  const raw = String(value ?? '').trim();
  if (raw.length > ALBUM_URL_MAX) return { issue: 'album_url_too_long' };
  let url;
  try { url = new URL(raw); } catch { return { issue: 'album_url_invalid' }; }
  if (url.protocol !== 'https:' || url.username || url.password) return { issue: 'album_url_invalid' };
  const host = url.hostname.toLowerCase();
  if (/(^|\.)goo\.gl$/u.test(host) || ['bit.ly', 'tinyurl.com', 't.co', 'rb.gy', 'shorturl.at', 'is.gd'].includes(host)) {
    return { issue: host === 'photos.app.goo.gl' ? 'album_url_photos' : 'album_url_short_link' };
  }
  if (host === 'photos.google.com') return { issue: 'album_url_photos' };
  if (host === 'docs.google.com') return { issue: 'album_url_docs' };
  if (host !== 'drive.google.com') return { issue: 'album_url_not_drive' };
  if (/^\/file\/d\//u.test(url.pathname) || url.pathname === '/open' || url.pathname === '/uc') return { issue: 'album_url_file' };
  const match = /^\/drive(?:\/u\/\d{1,2})?\/folders\/([^/]+)\/?$/u.exec(url.pathname);
  if (!match || !folderId.test(match[1])) return { issue: 'album_url_not_folder' };
  const resourceKey = url.searchParams.get('resourcekey');
  const key = resourceKey && /^[A-Za-z0-9_-]{1,200}$/u.test(resourceKey) ? resourceKey : null;
  return {
    url: 'https://drive.google.com/drive/folders/' + match[1] + (key ? '?resourcekey=' + key : ''),
    folderId: match[1],
    resourceKey: key,
  };
}

export const albumUrlIssue = value => parseAlbumUrl(value).issue ?? null;

// Accepts either a Google Drive folder link or a public SharePoint/OneDrive folder link for local room-photo scanning.
export function parsePhotoAlbumUrl(value) {
  const drive = parseAlbumUrl(value);
  if (!drive.issue) return { provider: 'gdrive', ...drive };
  if (drive.issue !== 'album_url_not_drive') return drive;
  const raw = String(value ?? '').trim();
  const url = new URL(raw);
  const host = url.hostname.toLowerCase();
  if (!sharepointHost.test(host)) return { issue: 'album_url_not_supported' };
  if (sharepointFileShare.test(url.pathname)) return { issue: 'album_url_file' };
  const isFolderShare = sharepointFolderShare.test(url.pathname);
  const isOnedriveAspx = /\/_layouts\/15\/onedrive\.aspx$/iu.test(url.pathname);
  const idParam = url.searchParams.get('id');
  if (!isFolderShare && !(isOnedriveAspx && idParam && idParam.startsWith('/'))) {
    return { issue: 'album_url_not_folder' };
  }
  const kept = new URLSearchParams();
  for (const key of sharepointParams) {
    const val = url.searchParams.get(key);
    if (val !== null && val !== '') kept.set(key, val);
  }
  const query = kept.toString();
  const canonicalUrl = url.origin + url.pathname + (query ? '?' + query : '');
  const spFolderId = ('sp:' + host + ':' + (isOnedriveAspx ? idParam : url.pathname)).slice(0, 200);
  return { provider: 'sharepoint', url: canonicalUrl, folderId: spFolderId, resourceKey: null };
}

export const photoAlbumUrlIssue = value => parsePhotoAlbumUrl(value).issue ?? null;
