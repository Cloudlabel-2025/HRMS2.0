package com.cloudlabel.hrms;

import java.nio.ByteBuffer;
import java.util.Arrays;
import javax.crypto.Cipher;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

final class DatabaseCipher {
    private static final byte[] MAGIC = { 'H', 'R', 'M', 'S', 1 };
    static byte[] encrypt(byte[] plaintext, SecretKey key) throws Exception {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key);
        cipher.updateAAD(MAGIC);
        byte[] iv = cipher.getIV(), ciphertext = cipher.doFinal(plaintext);
        return ByteBuffer.allocate(MAGIC.length + 1 + iv.length + ciphertext.length)
            .put(MAGIC).put((byte) iv.length).put(iv).put(ciphertext).array();
    }
    static byte[] decrypt(byte[] encoded, SecretKey key) throws Exception {
        if (encoded.length < 34 || !Arrays.equals(Arrays.copyOf(encoded, MAGIC.length), MAGIC)) throw new IllegalArgumentException("Invalid local database format");
        ByteBuffer buffer = ByteBuffer.wrap(encoded); buffer.position(MAGIC.length);
        int ivLength = buffer.get() & 0xff;
        if (ivLength != 12 || buffer.remaining() < ivLength + 16) throw new IllegalArgumentException("Invalid local database nonce");
        byte[] iv = new byte[ivLength]; buffer.get(iv);
        byte[] ciphertext = new byte[buffer.remaining()]; buffer.get(ciphertext);
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(128, iv)); cipher.updateAAD(MAGIC);
        return cipher.doFinal(ciphertext);
    }
}
