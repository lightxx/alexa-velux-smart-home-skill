import com.android.apksig.ApkVerifier;
import com.android.apksig.apk.ApkUtils;
import com.android.apksig.internal.apk.AndroidBinXmlParser;
import java.io.File;
import java.nio.ByteBuffer;
import java.security.MessageDigest;
import java.security.cert.X509Certificate;
import java.time.Instant;
import java.util.HexFormat;
import java.util.zip.ZipFile;

/** Verify the base APK and read its signed manifest without loading app code. */
class VerifyVeluxApk {
    // Observed on both the 3.4.0.0 and 3.4.2.0 Google Play releases.
    private static final String NETATMO =
        "dec2004c54539999d8be22c7ba68d9fd05b8fe6e71ce704a876b053309707644";
    private static final String PLAY =
        "3257d599a49d2c961a471ca9843f59d341a405884583fc087df4237b733bbd6d";

    private static String fingerprint(X509Certificate certificate) throws Exception {
        return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(certificate.getEncoded()));
    }

    public static void main(String[] args) throws Exception {
        var result = new ApkVerifier.Builder(new File(args[0])).build().verify();
        if (!result.isVerified() || result.getSignerCertificates().size() != 1
                || !NETATMO.equals(fingerprint(result.getSignerCertificates().get(0)))
                || !result.isSourceStampVerified()
                || !PLAY.equals(fingerprint(result.getSourceStampInfo().getCertificate()))) {
            throw new SecurityException("Unexpected APK signature or source stamp");
        }
        try (var apk = new ZipFile(args[0])) {
            var manifest = ByteBuffer.wrap(apk.getInputStream(apk.getEntry("AndroidManifest.xml")).readAllBytes());
            if (!"com.velux.active".equals(ApkUtils.getPackageNameFromBinaryAndroidManifest(manifest.duplicate()))) {
                throw new SecurityException("Unexpected package");
            }
            int version = ApkUtils.getVersionCodeFromBinaryAndroidManifest(manifest.duplicate());
            var xml = new AndroidBinXmlParser(manifest);
            while (xml.next() != AndroidBinXmlParser.EVENT_END_DOCUMENT) {
                if (xml.getEventType() != AndroidBinXmlParser.EVENT_START_ELEMENT) continue;
                if (!"manifest".equals(xml.getName())) break;
                for (int i = 0; i < xml.getAttributeCount(); i++) {
                    if ("versionName".equals(xml.getAttributeName(i))) {
                        System.out.println(xml.getAttributeStringValue(i));
                        System.out.println(version);
                        System.out.println(Instant.ofEpochSecond(result.getSourceStampInfo().getTimestampEpochSeconds()));
                        return;
                    }
                }
                break;
            }
            throw new SecurityException("Missing version name");
        }
    }
}
