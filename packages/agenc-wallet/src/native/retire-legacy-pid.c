// The 0.1.25 lock contains only decimal digits. Inspect and retire the
// very same NT file under exclusive sharing, before Node tries mkdir.
#define _WIN32_WINNT 0x0601
#define WIN32_LEAN_AND_MEAN
#include <windows.h>

static ULONGLONG ticks(FILETIME value) {
    return ((ULONGLONG)value.dwHighDateTime << 32) | value.dwLowDateTime;
}

static BOOL owner_gone(DWORD pid, const BY_HANDLE_FILE_INFORMATION *file) {
    HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (process == NULL) return GetLastError() == ERROR_INVALID_PARAMETER;
    DWORD status;
    if (GetExitCodeProcess(process, &status) && status != STILL_ACTIVE) {
        CloseHandle(process);
        return TRUE;
    }
    FILETIME start, end, kernel, user;
    BOOL ok = GetProcessTimes(process, &start, &end, &kernel, &user);
    CloseHandle(process);
    if (!ok) return FALSE;
    // A live process born after the PID was written is a different owner.
    ULONGLONG written = ticks(file->ftLastWriteTime);
    if (ticks(file->ftCreationTime) > written) written = ticks(file->ftCreationTime);
    return ticks(start) > written && ticks(start) - written > 10000000;
}

static BOOL retire(HANDLE handle) {
    BY_HANDLE_FILE_INFORMATION file;
    if (!GetFileInformationByHandle(handle, &file) ||
        (file.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) ||
        file.nFileSizeHigh || file.nFileSizeLow < 1 || file.nFileSizeLow > 10) return FALSE;
    char bytes[10];
    DWORD length;
    if (!ReadFile(handle, bytes, sizeof(bytes), &length, NULL) ||
        length != file.nFileSizeLow || bytes[0] == '0') return FALSE;
    ULONGLONG pid = 0;
    for (DWORD i = 0; i < length; ++i) {
        if (bytes[i] < '0' || bytes[i] > '9') return FALSE;
        pid = pid * 10 + (bytes[i] - '0');
    }
    if (pid > 0x7fffffff || !owner_gone((DWORD)pid, &file)) return FALSE;
    FILE_DISPOSITION_INFO disposition = { TRUE };
    return SetFileInformationByHandle(handle, FileDispositionInfo, &disposition, sizeof(disposition));
}

void entry(void) {
    static WCHAR path[32768];
    DWORD size = GetEnvironmentVariableW(L"AGENC_LEGACY_LOCK", path, 32768);
    if (size == 0 || size >= 32768) ExitProcess(1);
    HANDLE file = CreateFileW(path, GENERIC_READ | DELETE, 0, NULL, OPEN_EXISTING,
                              FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    if (file == INVALID_HANDLE_VALUE) ExitProcess(1);
    BOOL retired = retire(file);
    CloseHandle(file);
    ExitProcess(retired ? 0 : 1);
}
