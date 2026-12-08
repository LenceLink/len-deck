package app.pi.mobile.phonefiles;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;

import androidx.activity.result.ActivityResult;
import androidx.documentfile.provider.DocumentFile;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;

/**
 * SAF（Storage Access Framework）文件桥。
 *
 * 只访问用户通过系统目录选择器明确授权的目录；每个目录的 tree URI 持久化在
 * SharedPreferences 中，所有路径都相对该目录解析，禁止 `..` 越界。
 */
@CapacitorPlugin(name = "PiPhoneFiles")
public final class PiPhoneFilesPlugin extends Plugin {

    private static final String PREFS = "pi_phone_files";
    private static final String KEY_ROOTS = "roots";
    private static final int DEFAULT_MAX_BYTES = 512 * 1024;
    private static final int MAX_WRITE_BYTES = 2 * 1024 * 1024;

    private SharedPreferences prefs() {
        return getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private JSONArray readRoots() {
        String raw = prefs().getString(KEY_ROOTS, "[]");
        try {
            return new JSONArray(raw);
        } catch (JSONException ignored) {
            return new JSONArray();
        }
    }

    private void writeRoots(JSONArray roots) {
        prefs().edit().putString(KEY_ROOTS, roots.toString()).apply();
    }

    private JSObject rootToJs(JSONObject root) throws JSONException {
        JSObject obj = new JSObject();
        obj.put("id", root.getString("id"));
        obj.put("name", root.optString("name", "手机目录"));
        obj.put("uri", root.getString("uri"));
        return obj;
    }

    @PluginMethod
    public void getRoots(PluginCall call) {
        try {
            JSONArray roots = readRoots();
            JSArray out = new JSArray();
            for (int i = 0; i < roots.length(); i++) out.put(rootToJs(roots.getJSONObject(i)));
            JSObject data = new JSObject();
            data.put("roots", out);
            call.resolve(data);
        } catch (JSONException failure) {
            call.reject("读取授权目录失败：" + failure.getMessage());
        }
    }

    @PluginMethod
    public void pickDirectory(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
        intent.addFlags(
            Intent.FLAG_GRANT_READ_URI_PERMISSION
                | Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION
                | Intent.FLAG_GRANT_PREFIX_URI_PERMISSION
        );
        startActivityForResult(call, intent, "pickDirectoryResult");
    }

    @ActivityCallback
    private void pickDirectoryResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null) {
            call.reject("已取消选择目录", "CANCELLED");
            return;
        }
        Intent data = result.getData();
        Uri uri = data.getData();
        if (uri == null) {
            call.reject("没有选择目录", "NO_URI");
            return;
        }
        try {
            int flags = data.getFlags() & (Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
            getContext().getContentResolver().takePersistableUriPermission(uri, flags);
            DocumentFile dir = DocumentFile.fromTreeUri(getContext(), uri);
            String name = dir != null && dir.getName() != null ? dir.getName() : "手机目录";
            JSONArray roots = readRoots();
            String id = uri.toString();
            // 同一目录重复授权时只更新显示名，不重复添加。
            for (int i = 0; i < roots.length(); i++) {
                JSONObject existing = roots.getJSONObject(i);
                if (id.equals(existing.optString("id"))) {
                    existing.put("name", name);
                    writeRoots(roots);
                    call.resolve(rootToJs(existing));
                    return;
                }
            }
            JSONObject root = new JSONObject();
            root.put("id", id);
            root.put("name", name);
            root.put("uri", id);
            roots.put(root);
            writeRoots(roots);
            call.resolve(rootToJs(root));
        } catch (Exception failure) {
            call.reject("授权目录失败：" + failure.getMessage());
        }
    }

    @PluginMethod
    public void revokeRoot(PluginCall call) {
        String id = call.getString("id");
        if (id == null || id.isEmpty()) {
            call.reject("缺少目录 id。", "INVALID_ARGS");
            return;
        }
        try {
            JSONArray roots = readRoots();
            JSONArray kept = new JSONArray();
            for (int i = 0; i < roots.length(); i++) {
                JSONObject root = roots.getJSONObject(i);
                if (!id.equals(root.optString("id"))) kept.put(root);
            }
            writeRoots(kept);
            try {
                getContext().getContentResolver().releasePersistableUriPermission(
                    Uri.parse(id),
                    Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                );
            } catch (SecurityException ignored) {
                // 系统已经收回授权时忽略，列表清理才是关键。
            }
            call.resolve();
        } catch (JSONException failure) {
            call.reject("撤销授权失败：" + failure.getMessage());
        }
    }

    private DocumentFile requireRoot(PluginCall call) {
        String id = call.getString("root");
        if (id == null || id.isEmpty()) {
            call.reject("缺少 root（请先调用 roots 查看授权目录）。", "INVALID_ARGS");
            return null;
        }
        DocumentFile root = DocumentFile.fromTreeUri(getContext(), Uri.parse(id));
        if (root == null || !root.exists() || !root.canRead()) {
            call.reject("授权目录不存在或已失效，请重新添加目录。", "ROOT_UNAVAILABLE");
            return null;
        }
        return root;
    }

    private static List<String> splitPath(String path) {
        List<String> parts = new ArrayList<>();
        String value = path == null ? "" : path.trim();
        for (String segment : value.split("/")) {
            if (segment.isEmpty() || segment.equals(".")) continue;
            if (segment.equals("..")) throw new IllegalArgumentException("路径不能包含 ..");
            parts.add(segment);
        }
        return parts;
    }

    private static String joinPath(List<String> parts) {
        return parts.isEmpty() ? "/" : "/" + String.join("/", parts);
    }

    private static DocumentFile findChild(DocumentFile parent, String name) {
        for (DocumentFile child : parent.listFiles()) {
            if (name.equals(child.getName())) return child;
        }
        return null;
    }

    private DocumentFile resolve(DocumentFile root, String path) {
        DocumentFile current = root;
        for (String segment : splitPath(path)) {
            DocumentFile next = findChild(current, segment);
            if (next == null) throw new IllegalArgumentException("路径不存在：" + joinPath(splitPath(path)));
            current = next;
        }
        return current;
    }

    @PluginMethod
    public void list(PluginCall call) {
        DocumentFile root = requireRoot(call);
        if (root == null) return;
        try {
            String path = call.getString("path", "/");
            DocumentFile dir = resolve(root, path);
            if (!dir.isDirectory()) {
                call.reject("目标不是目录。", "NOT_DIRECTORY");
                return;
            }
            List<DocumentFile> children = new ArrayList<>();
            for (DocumentFile child : dir.listFiles()) children.add(child);
            Collections.sort(children, new Comparator<DocumentFile>() {
                @Override
                public int compare(DocumentFile a, DocumentFile b) {
                    if (a.isDirectory() != b.isDirectory()) return a.isDirectory() ? -1 : 1;
                    String an = a.getName() == null ? "" : a.getName();
                    String bn = b.getName() == null ? "" : b.getName();
                    return an.compareToIgnoreCase(bn);
                }
            });
            JSArray entries = new JSArray();
            List<String> base = splitPath(path);
            for (DocumentFile child : children) {
                String name = child.getName();
                if (name == null || name.isEmpty()) continue;
                JSObject entry = new JSObject();
                entry.put("name", name);
                List<String> childPath = new ArrayList<>(base);
                childPath.add(name);
                entry.put("path", joinPath(childPath));
                entry.put("directory", child.isDirectory());
                entry.put("size", child.length());
                entry.put("lastModified", child.lastModified());
                entries.put(entry);
            }
            JSObject data = new JSObject();
            data.put("root", call.getString("root"));
            data.put("path", joinPath(base));
            data.put("name", dir.getName() == null ? "" : dir.getName());
            data.put("entries", entries);
            call.resolve(data);
        } catch (Exception failure) {
            call.reject("读取目录失败：" + failure.getMessage());
        }
    }

    @PluginMethod
    public void read(PluginCall call) {
        DocumentFile root = requireRoot(call);
        if (root == null) return;
        try {
            DocumentFile file = resolve(root, call.getString("path", ""));
            if (!file.isFile()) {
                call.reject("目标不是文件。", "NOT_FILE");
                return;
            }
            int maxBytes = call.getInt("maxBytes", DEFAULT_MAX_BYTES);
            if (maxBytes <= 0) maxBytes = DEFAULT_MAX_BYTES;
            InputStream input = getContext().getContentResolver().openInputStream(file.getUri());
            if (input == null) {
                call.reject("无法打开文件。", "OPEN_FAILED");
                return;
            }
            ByteArrayOutputStream output = new ByteArrayOutputStream();
            byte[] buffer = new byte[8192];
            int total = 0;
            boolean truncated = false;
            try {
                int read;
                while ((read = input.read(buffer)) != -1) {
                    int remaining = maxBytes - total;
                    if (remaining <= 0) {
                        truncated = true;
                        break;
                    }
                    int take = Math.min(read, remaining);
                    output.write(buffer, 0, take);
                    total += take;
                    if (take < read) {
                        truncated = true;
                        break;
                    }
                }
            } finally {
                input.close();
            }
            JSObject data = new JSObject();
            data.put("text", output.toString(StandardCharsets.UTF_8.name()));
            data.put("size", file.length());
            data.put("truncated", truncated);
            call.resolve(data);
        } catch (Exception failure) {
            call.reject("读取文件失败：" + failure.getMessage());
        }
    }

    private static String mimeTypeFor(String name) {
        String lower = name == null ? "" : name.toLowerCase();
        if (lower.endsWith(".json")) return "application/json";
        if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html";
        if (lower.endsWith(".xml")) return "text/xml";
        if (lower.endsWith(".md") || lower.endsWith(".txt") || lower.endsWith(".log") || lower.endsWith(".csv")) return "text/plain";
        return "application/octet-stream";
    }

    @PluginMethod
    public void write(PluginCall call) {
        DocumentFile root = requireRoot(call);
        if (root == null) return;
        try {
            String content = call.getString("content", "");
            byte[] bytes = content.getBytes(StandardCharsets.UTF_8);
            if (bytes.length > MAX_WRITE_BYTES) {
                call.reject("内容超过 2MB 限制。", "TOO_LARGE");
                return;
            }
            List<String> parts = splitPath(call.getString("path", ""));
            if (parts.isEmpty()) {
                call.reject("缺少文件名。", "INVALID_ARGS");
                return;
            }
            String name = parts.remove(parts.size() - 1);
            DocumentFile parent = resolve(root, joinPath(parts));
            if (!parent.isDirectory()) {
                call.reject("父路径不是目录。", "NOT_DIRECTORY");
                return;
            }
            DocumentFile target = findChild(parent, name);
            if (target != null && target.isDirectory()) {
                call.reject("目标同名项是目录。", "IS_DIRECTORY");
                return;
            }
            if (target == null) target = parent.createFile(mimeTypeFor(name), name);
            if (target == null) {
                call.reject("无法创建文件。", "CREATE_FAILED");
                return;
            }
            boolean append = Boolean.TRUE.equals(call.getBoolean("append"));
            OutputStream output = getContext().getContentResolver().openOutputStream(target.getUri(), append ? "wa" : "wt");
            if (output == null) {
                call.reject("无法写入文件。", "OPEN_FAILED");
                return;
            }
            try {
                output.write(bytes);
                output.flush();
            } finally {
                output.close();
            }
            List<String> resultPath = new ArrayList<>(parts);
            resultPath.add(name);
            JSObject data = new JSObject();
            data.put("path", joinPath(resultPath));
            data.put("size", target.length());
            call.resolve(data);
        } catch (Exception failure) {
            call.reject("写入文件失败：" + failure.getMessage());
        }
    }

    @PluginMethod
    public void mkdir(PluginCall call) {
        DocumentFile root = requireRoot(call);
        if (root == null) return;
        try {
            List<String> parts = splitPath(call.getString("path", ""));
            if (parts.isEmpty()) {
                call.reject("缺少目录名。", "INVALID_ARGS");
                return;
            }
            String name = parts.remove(parts.size() - 1);
            DocumentFile parent = resolve(root, joinPath(parts));
            if (!parent.isDirectory()) {
                call.reject("父路径不是目录。", "NOT_DIRECTORY");
                return;
            }
            if (findChild(parent, name) != null) {
                call.reject("同名项已存在。", "ALREADY_EXISTS");
                return;
            }
            DocumentFile dir = parent.createDirectory(name);
            if (dir == null) {
                call.reject("无法创建目录。", "CREATE_FAILED");
                return;
            }
            List<String> resultPath = new ArrayList<>(parts);
            resultPath.add(name);
            JSObject data = new JSObject();
            data.put("path", joinPath(resultPath));
            call.resolve(data);
        } catch (Exception failure) {
            call.reject("创建目录失败：" + failure.getMessage());
        }
    }

    @PluginMethod
    public void delete(PluginCall call) {
        DocumentFile root = requireRoot(call);
        if (root == null) return;
        try {
            String path = call.getString("path", "");
            if (splitPath(path).isEmpty()) {
                call.reject("不能删除授权目录本身。", "INVALID_ARGS");
                return;
            }
            DocumentFile target = resolve(root, path);
            boolean deleted = target.delete();
            if (!deleted) {
                call.reject("删除失败（系统拒绝或文件只读）。", "DELETE_FAILED");
                return;
            }
            JSObject data = new JSObject();
            data.put("deleted", true);
            call.resolve(data);
        } catch (Exception failure) {
            call.reject("删除失败：" + failure.getMessage());
        }
    }

    @PluginMethod
    public void rename(PluginCall call) {
        DocumentFile root = requireRoot(call);
        if (root == null) return;
        try {
            String path = call.getString("path", "");
            List<String> parts = splitPath(path);
            if (parts.isEmpty()) {
                call.reject("不能重命名授权目录本身。", "INVALID_ARGS");
                return;
            }
            String newName = call.getString("newName", "").trim();
            if (newName.isEmpty() || newName.contains("/") || newName.equals(".") || newName.equals("..")) {
                call.reject("新名称不合法。", "INVALID_ARGS");
                return;
            }
            DocumentFile target = resolve(root, path);
            if (!target.renameTo(newName)) {
                call.reject("重命名失败（系统拒绝或同名项已存在）。", "RENAME_FAILED");
                return;
            }
            parts.remove(parts.size() - 1);
            parts.add(newName);
            JSObject data = new JSObject();
            data.put("path", joinPath(parts));
            call.resolve(data);
        } catch (Exception failure) {
            call.reject("重命名失败：" + failure.getMessage());
        }
    }
}
