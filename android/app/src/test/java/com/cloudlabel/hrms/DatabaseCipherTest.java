package com.cloudlabel.hrms;
import static org.junit.Assert.*;
import org.junit.Test;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;

public class DatabaseCipherTest {
    private SecretKey key() throws Exception { KeyGenerator generator = KeyGenerator.getInstance("AES"); generator.init(256); return generator.generateKey(); }
    @Test public void encryptedDatabaseReopensAndDoesNotContainPlaintext() throws Exception {
        SecretKey key = key(); byte[] data = "SQLite local attendance and pending requests".getBytes(StandardCharsets.UTF_8);
        byte[] encoded = DatabaseCipher.encrypt(data,key);
        assertArrayEquals(data,DatabaseCipher.decrypt(encoded,key));
        assertFalse(new String(encoded,StandardCharsets.ISO_8859_1).contains("attendance"));
        assertFalse(Arrays.equals(encoded,DatabaseCipher.encrypt(data,key)));
    }
    @Test public void corruptionAndAnotherKeyAreRejected() throws Exception {
        SecretKey key = key(); byte[] encoded = DatabaseCipher.encrypt(new byte[100],key);
        try { DatabaseCipher.decrypt(encoded,key()); fail("Different key accepted"); } catch (javax.crypto.AEADBadTagException expected) {}
        encoded[encoded.length-1] ^= 1;
        try { DatabaseCipher.decrypt(encoded,key); fail("Corrupted database accepted"); } catch (javax.crypto.AEADBadTagException expected) {}
    }
}
