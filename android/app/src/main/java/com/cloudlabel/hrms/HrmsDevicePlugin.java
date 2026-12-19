package com.cloudlabel.hrms;

import android.content.Intent;
import android.net.Uri;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.AtomicFile;
import android.util.Base64;
import android.webkit.CookieManager;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.*;
import java.net.URL;
import java.security.KeyStore;
import java.util.*;
import java.util.concurrent.*;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONObject;

@CapacitorPlugin(name = "HrmsDevice")
public class HrmsDevicePlugin extends Plugin {
    private static final String SERVER = "hrms-2-0-gamma.vercel.app";
    private static final String KEY = "hrms-local-database-v1";
    private final ExecutorService workers = Executors.newFixedThreadPool(4);
    private final Object databaseLock = new Object();

    private void local(PluginCall call, Runnable action) {
        getActivity().runOnUiThread(() -> {
            Uri page = Uri.parse(bridge.getWebView().getUrl());
            if (!"https".equals(page.getScheme()) || !"localhost".equals(page.getHost())) { call.reject("Local app context required"); return; }
            workers.execute(action);
        });
    }
    private SecretKey key() throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore"); store.load(null);
        if (!store.containsAlias(KEY)) {
            KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
            generator.init(new KeyGenParameterSpec.Builder(KEY, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).setKeySize(256).build());
            generator.generateKey();
        }
        return (SecretKey) store.getKey(KEY, null);
    }
    private AtomicFile databaseFile() { return new AtomicFile(new File(getContext().getNoBackupFilesDir(), "hrms.sqlite.enc")); }

    @PluginMethod public void loadDatabase(PluginCall call) {
        local(call, () -> { synchronized (databaseLock) {
            try {
                AtomicFile file = databaseFile();
                if (!file.getBaseFile().exists() && !new File(file.getBaseFile() + ".bak").exists()) { call.resolve(new JSObject().put("data", "")); return; }
                byte[] plaintext = DatabaseCipher.decrypt(file.readFully(), key());
                call.resolve(new JSObject().put("data", Base64.encodeToString(plaintext, Base64.NO_WRAP)));
            } catch (Exception error) { call.reject("Saved local storage could not be opened. Existing files have been preserved."); }
        } });
    }
    @PluginMethod public void saveDatabase(PluginCall call) {
        local(call, () -> { synchronized (databaseLock) {
            AtomicFile file = databaseFile(); FileOutputStream output = null;
            try {
                String data = call.getString("data", "");
                if (data.length() > 180 * 1024 * 1024) throw new IOException("Storage limit exceeded");
                byte[] plaintext = Base64.decode(data, Base64.DEFAULT);
                byte[] encoded = DatabaseCipher.encrypt(plaintext, key());
                output = file.startWrite(); output.write(encoded); file.finishWrite(output); output = null;
                call.resolve();
            } catch (Exception error) { if (output != null) file.failWrite(output); call.reject("Local save failed. Free device storage and retry before closing HRMS."); }
        } });
    }
    private static byte[] readLimited(InputStream input) throws IOException {
        if (input == null) return new byte[0];
        try (InputStream source = input; ByteArrayOutputStream output = new ByteArrayOutputStream()) {
            byte[] chunk = new byte[8192]; int read;
            while ((read = source.read(chunk)) != -1) { if (output.size() + read > 64 * 1024 * 1024) throw new IOException("Response too large"); output.write(chunk, 0, read); }
            return output.toByteArray();
        }
    }
    @PluginMethod public void request(PluginCall call) {
        local(call, () -> {
            HttpsURLConnection connection = null;
            try {
                URL url = new URL(call.getString("url", ""));
                if (!"https".equals(url.getProtocol()) || !SERVER.equals(url.getHost()) || url.getUserInfo() != null || (url.getPort() != -1 && url.getPort() != 443)) throw new IOException("Untrusted server address");
                String method = call.getString("method", "GET");
                if (!Arrays.asList("GET","HEAD","POST","PUT","PATCH","DELETE").contains(method)) throw new IOException("Unsupported method");
                connection = (HttpsURLConnection) url.openConnection();
                connection.setInstanceFollowRedirects(false); connection.setConnectTimeout(15000); connection.setReadTimeout(30000); connection.setRequestMethod(method);
                JSObject headers = call.getObject("headers", new JSObject());
                for (String name : Arrays.asList("content-type","accept","x-impersonate")) if (headers.has(name)) connection.setRequestProperty(name, headers.getString(name));
                String cookie = CookieManager.getInstance().getCookie(url.toString());
                if (cookie != null) connection.setRequestProperty("Cookie", cookie);
                String body = call.getString("body", "");
                if (!body.isEmpty() && !method.equals("GET") && !method.equals("HEAD")) {
                    byte[] bytes = Base64.decode(body, Base64.DEFAULT); connection.setDoOutput(true); connection.setFixedLengthStreamingMode(bytes.length);
                    try (OutputStream output = connection.getOutputStream()) { output.write(bytes); }
                }
                int status = connection.getResponseCode();
                List<String> cookies = new ArrayList<>();
                for (Map.Entry<String,List<String>> entry : connection.getHeaderFields().entrySet()) if (entry.getKey() != null && entry.getKey().equalsIgnoreCase("set-cookie")) cookies.addAll(entry.getValue());
                if (!cookies.isEmpty()) {
                    CountDownLatch ready = new CountDownLatch(cookies.size());
                    getActivity().runOnUiThread(() -> { for (String value : cookies) CookieManager.getInstance().setCookie(url.toString(), value, result -> ready.countDown()); });
                    if (!ready.await(10, TimeUnit.SECONDS)) throw new IOException("Session save timed out");
                    CookieManager.getInstance().flush();
                }
                JSObject responseHeaders = new JSObject();
                for (String name : Arrays.asList("content-type","content-disposition")) { String value = connection.getHeaderField(name); if (value != null) responseHeaders.put(name, value); }
                byte[] bytes = readLimited(status >= 400 ? connection.getErrorStream() : connection.getInputStream());
                call.resolve(new JSObject().put("status", status).put("headers", responseHeaders).put("body", Base64.encodeToString(bytes, Base64.NO_WRAP)));
            } catch (Exception error) { call.reject("Cannot reach the HRMS server. Local work is preserved; reconnect and use Sync Now."); }
            finally { if (connection != null) connection.disconnect(); }
        });
    }
    @PluginMethod public void clearSession(PluginCall call) {
        local(call, () -> getActivity().runOnUiThread(() -> CookieManager.getInstance().removeAllCookies(result -> { CookieManager.getInstance().flush(); call.resolve(); })));
    }
    @PluginMethod public void shareFile(PluginCall call) {
        local(call, () -> {
            try {
                String name = new File(call.getString("name", "HRMS-export")).getName().replaceAll("[^a-zA-Z0-9._ -]", "_");
                String type = call.getString("type", "application/octet-stream");
                File directory = new File(getContext().getCacheDir(), "hrms-exports"); if (!directory.exists() && !directory.mkdirs()) throw new IOException("Export directory unavailable");
                File output = new File(directory, name);
                try (FileOutputStream stream = new FileOutputStream(output)) { stream.write(Base64.decode(call.getString("data", ""), Base64.DEFAULT)); }
                Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", output);
                Intent intent = new Intent(Intent.ACTION_SEND).setType(type).putExtra(Intent.EXTRA_STREAM, uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                getActivity().runOnUiThread(() -> { getActivity().startActivity(Intent.createChooser(intent, "Save or share HRMS file")); call.resolve(); });
            } catch (Exception error) { call.reject("Could not export this file"); }
        });
    }
    @Override protected void handleOnDestroy() { workers.shutdownNow(); super.handleOnDestroy(); }
}
