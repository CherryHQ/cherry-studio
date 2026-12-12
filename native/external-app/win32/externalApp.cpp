#include <windows.h>
#include <shlobj.h>
#include <shlwapi.h>
#include <wrl/client.h>
#include <wincodec.h>
#include <wincrypt.h>
#include <filesystem>
#include <iterator>
#include <set>
#include <stdexcept>
#include "../externalApp.h"

using Microsoft::WRL::ComPtr;
namespace {
void Check(HRESULT result) {
  if (FAILED(result)) throw std::runtime_error("Windows file association operation failed");
}
struct Apartment {
  Apartment() { Check(CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED)); }
  ~Apartment() { CoUninitialize(); }
};
std::wstring Wide(const std::string& text) {
  int size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), static_cast<int>(text.size()), nullptr, 0);
  if (!size) throw std::runtime_error("Invalid UTF-8");
  std::wstring result(size, L'\0');
  MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), static_cast<int>(text.size()), result.data(), size);
  return result;
}
std::string Utf8(const std::wstring& text) {
  if (text.empty()) return {};
  int size = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, text.data(), static_cast<int>(text.size()), nullptr, 0, nullptr, nullptr);
  if (!size) throw std::runtime_error("Invalid UTF-16");
  std::string result(size, '\0');
  WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, text.data(), static_cast<int>(text.size()), result.data(), size, nullptr, nullptr);
  return result;
}
std::wstring TakeString(PWSTR value) {
  std::wstring result = value ? value : L"";
  CoTaskMemFree(value);
  return result;
}
std::wstring Association(const std::wstring& extension, ASSOCSTR field) {
  DWORD length = 0;
  AssocQueryStringW(ASSOCF_NONE, field, extension.c_str(), nullptr, nullptr, &length);
  if (!length) return {};
  std::wstring result(length, L'\0');
  if (FAILED(AssocQueryStringW(ASSOCF_NONE, field, extension.c_str(), nullptr, result.data(), &length))) return {};
  result.resize(wcslen(result.c_str()));
  return result;
}
bool SameIdentity(const std::wstring& a, const std::wstring& b) {
  return !a.empty() && !b.empty() && CompareStringOrdinal(a.c_str(), -1, b.c_str(), -1, TRUE) == CSTR_EQUAL;
}
ComPtr<IEnumAssocHandlers> Handlers(const std::wstring& source) {
  ComPtr<IEnumAssocHandlers> result;
  if (!source.empty()) Check(SHAssocEnumHandlers(source.c_str(), ASSOC_FILTER_NONE, &result));
  return result;
}
bool IsDirectory(const std::filesystem::path& target) {
  std::error_code error;
  return std::filesystem::is_directory(target, error);
}
// Shell association sources for a path. Folders are registered as the "Folder" and "Directory"
// programmatic identifiers instead of a file name extension, so both are enumerated and merged.
std::vector<std::wstring> AssociationSources(const std::filesystem::path& target, bool directory) {
  if (directory) return {L"Folder", L"Directory"};
  const auto extension = target.extension().wstring();
  if (extension.empty()) return {};
  return {extension};
}
// Windows Explorer opens folders itself; the service presents it as the file manager row instead.
bool IsFileManager(const std::wstring& id) {
  const auto name = std::filesystem::path(id).filename().wstring();
  return !name.empty() && CompareStringOrdinal(name.c_str(), -1, L"explorer.exe", -1, TRUE) == CSTR_EQUAL;
}
std::wstring Identity(IAssocHandler* handler) {
  PWSTR name = nullptr;
  Check(handler->GetName(&name));
  return TakeString(name);
}

std::string EncodeIcon(IWICImagingFactory* factory, IWICBitmapSource* bitmap) {
  ComPtr<IStream> stream;
  ComPtr<IWICBitmapEncoder> encoder;
  ComPtr<IWICBitmapFrameEncode> frame;
  if (FAILED(CreateStreamOnHGlobal(nullptr, TRUE, &stream)) ||
      FAILED(factory->CreateEncoder(GUID_ContainerFormatPng, nullptr, &encoder)) ||
      FAILED(encoder->Initialize(stream.Get(), WICBitmapEncoderNoCache)) ||
      FAILED(encoder->CreateNewFrame(&frame, nullptr)) || FAILED(frame->Initialize(nullptr)) ||
      FAILED(frame->WriteSource(bitmap, nullptr)) || FAILED(frame->Commit()) || FAILED(encoder->Commit())) return {};
  STATSTG stat{};
  if (FAILED(stream->Stat(&stat, STATFLAG_NONAME)) || stat.cbSize.HighPart || !stat.cbSize.LowPart) return {};
  HGLOBAL memory = nullptr;
  if (FAILED(GetHGlobalFromStream(stream.Get(), &memory))) return {};
  auto bytes = static_cast<const BYTE*>(GlobalLock(memory));
  if (!bytes) return {};
  DWORD size = 0;
  const DWORD flags = CRYPT_STRING_BASE64 | CRYPT_STRING_NOCRLF;
  std::string encoded;
  if (CryptBinaryToStringA(bytes, stat.cbSize.LowPart, flags, nullptr, &size)) {
    encoded.resize(size);
    if (CryptBinaryToStringA(bytes, stat.cbSize.LowPart, flags, encoded.data(), &size)) encoded.resize(size);
    else encoded.clear();
  }
  GlobalUnlock(memory);
  while (!encoded.empty() && encoded.back() == '\0') encoded.pop_back();
  return encoded.empty() ? std::string{} : "data:image/png;base64," + encoded;
}

std::string Icon(IAssocHandler* handler, const std::wstring& id) {
  ComPtr<IWICImagingFactory> factory;
  if (FAILED(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&factory)))) return {};
  ComPtr<IWICBitmap> bitmap;
  if (!std::filesystem::path(id).is_absolute()) {
    ComPtr<IShellItemImageFactory> item;
    const auto parsingName = L"shell:AppsFolder\\" + id;
    HBITMAP image = nullptr;
    if (SUCCEEDED(SHCreateItemFromParsingName(parsingName.c_str(), nullptr, IID_PPV_ARGS(&item))) &&
        SUCCEEDED(item->GetImage({32, 32}, SIIGBF_ICONONLY, &image))) {
      const HRESULT result = factory->CreateBitmapFromHBITMAP(image, nullptr, WICBitmapUseAlpha, &bitmap);
      DeleteObject(image);
      if (SUCCEEDED(result)) return EncodeIcon(factory.Get(), bitmap.Get());
    }
  }
  PWSTR rawPath = nullptr;
  int index = 0;
  const HRESULT location = handler->GetIconLocation(&rawPath, &index);
  const auto iconPath = TakeString(rawPath);
  if (FAILED(location) || iconPath.empty()) return {};
  HICON icon = nullptr;
  if (FAILED(SHDefExtractIconW(iconPath.c_str(), index, 0, &icon, nullptr, 32)) || !icon) return {};
  const HRESULT result = factory->CreateBitmapFromHICON(icon, &bitmap);
  DestroyIcon(icon);
  return SUCCEEDED(result) ? EncodeIcon(factory.Get(), bitmap.Get()) : std::string{};
}
}
namespace external_app {
Listing List(const std::string& path) {
  Apartment apartment;
  const std::filesystem::path target(Wide(path));
  const bool directory = IsDirectory(target);
  const auto extension = target.extension().wstring();
  const auto defaultExe =
      directory || extension.empty() ? L"" : Association(extension, ASSOCSTR_EXECUTABLE);
  const auto defaultAppId = directory || extension.empty() ? L"" : Association(extension, ASSOCSTR_APPID);
  Listing result;
  std::set<std::wstring> seen;
  for (const auto& source : AssociationSources(target, directory)) {
    auto enumeration = Handlers(source);
    ComPtr<IAssocHandler> handler;
    while (enumeration && enumeration->Next(1, handler.ReleaseAndGetAddressOf(), nullptr) == S_OK) {
      const auto id = Identity(handler.Get());
      if (id.empty() || !seen.insert(id).second || (directory && IsFileManager(id))) continue;
      PWSTR rawName = nullptr;
      handler->GetUIName(&rawName);
      const auto name = TakeString(rawName);
      Application entry{Utf8(id), Utf8(name.empty() ? std::filesystem::path(id).filename().wstring() : name), {}, {}};
      if (std::filesystem::path(id).is_absolute()) entry.iconPath = Utf8(id);
      entry.iconDataUrl = Icon(handler.Get(), id);
      result.applications.push_back(entry);
      if (!directory && (SameIdentity(id, defaultExe) || SameIdentity(id, defaultAppId))) result.defaultApplication = entry;
    }
  }
  if (!result.defaultApplication && !directory && !extension.empty()) {
    const auto name = Association(extension, ASSOCSTR_FRIENDLYAPPNAME);
    if (!name.empty()) result.defaultApplication = Application{Utf8(defaultAppId.empty() ? defaultExe : defaultAppId), Utf8(name), Utf8(defaultExe), {}};
  }
  return result;
}
void Invoke(IAssocHandler* handler, const std::wstring& file) {
  PIDLIST_ABSOLUTE pidl = nullptr;
  Check(SHParseDisplayName(file.c_str(), nullptr, &pidl, 0, nullptr));
  ComPtr<IShellFolder> parent;
  PCUITEMID_CHILD child = nullptr;
  HRESULT result = SHBindToParent(pidl, IID_PPV_ARGS(&parent), &child);
  ComPtr<IDataObject> data;
  if (SUCCEEDED(result)) result = parent->GetUIObjectOf(nullptr, 1, &child, IID_IDataObject, nullptr,
                                                     reinterpret_cast<void**>(data.GetAddressOf()));
  CoTaskMemFree(pidl);
  Check(result);
  Check(handler->Invoke(data.Get()));
}
void Open(const std::string& path, const std::string& applicationId) {
  Apartment apartment;
  const std::filesystem::path target(Wide(path));
  const auto file = target.wstring();
  const auto selectedId = Wide(applicationId);
  for (const auto& source : AssociationSources(target, IsDirectory(target))) {
    auto enumeration = Handlers(source);
    ComPtr<IAssocHandler> handler;
    while (enumeration && enumeration->Next(1, handler.ReleaseAndGetAddressOf(), nullptr) == S_OK) {
      if (Identity(handler.Get()) != selectedId) continue;
      Invoke(handler.Get(), file);
      return;
    }
  }
  throw std::runtime_error("Application is no longer associated with this file");
}
void UpdatePackageShortcut(const std::string& shortcut, const std::string& expectedTarget,
                           const std::string& expectedArguments, const std::string& applicationId) {
  Apartment apartment;
  const std::filesystem::path file(Wide(shortcut));
  if (!SameIdentity(file.extension(), L".lnk") ||
      !std::filesystem::is_regular_file(std::filesystem::symlink_status(file)))
    throw std::runtime_error("Expected an existing Windows shortcut");

  const auto id = Wide(applicationId);
  if (id.empty() || id.find_first_not_of(L"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-!") !=
                        std::wstring::npos || id.find(L'!') == std::wstring::npos)
    throw std::runtime_error("Invalid package app ID");

  ComPtr<IShellLinkW> previous;
  Check(CoCreateInstance(CLSID_ShellLink, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&previous)));
  ComPtr<IPersistFile> previousFile;
  Check(previous.As(&previousFile));
  Check(previousFile->Load(file.c_str(), STGM_READ));
  std::wstring target(32768, L'\0'), arguments(32768, L'\0');
  Check(previous->GetPath(target.data(), static_cast<int>(target.size()), nullptr, SLGP_RAWPATH));
  Check(previous->GetArguments(arguments.data(), static_cast<int>(arguments.size())));
  if (!SameIdentity(std::filesystem::path(target.c_str()).lexically_normal(), Wide(expectedTarget)) ||
      std::wstring(arguments.c_str()) != (expectedArguments.empty() ? L"" : Wide(expectedArguments)))
    throw std::runtime_error("The Windows shortcut no longer points to the previous application");

  ComPtr<IShellLinkW> replacement;
  Check(CoCreateInstance(CLSID_ShellLink, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&replacement)));
  PIDLIST_ABSOLUTE item = nullptr;
  Check(SHParseDisplayName((L"shell:AppsFolder\\" + id).c_str(), nullptr, &item, 0, nullptr));
  const HRESULT setTarget = replacement->SetIDList(item);
  CoTaskMemFree(item);
  Check(setTarget);

  ComPtr<IPersistFile> replacementFile;
  Check(replacement.As(&replacementFile));
  GUID guid;
  Check(CoCreateGuid(&guid));
  wchar_t name[40]{};
  if (!StringFromGUID2(guid, name, static_cast<int>(std::size(name))))
    throw std::runtime_error("Could not name the replacement shortcut");
  const auto temporary = file.parent_path() / (std::wstring(name) + L".lnk");
  HRESULT result = replacementFile->Save(temporary.c_str(), TRUE);
  if (SUCCEEDED(result) && !ReplaceFileW(file.c_str(), temporary.c_str(), nullptr, 0, nullptr, nullptr))
    result = HRESULT_FROM_WIN32(GetLastError());
  if (FAILED(result)) {
    DeleteFileW(temporary.c_str());
    throw std::runtime_error("Could not replace the Windows shortcut");
  }
}

}
