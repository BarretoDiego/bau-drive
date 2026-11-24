package dev.barreto.arquivotecatls

import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.pdf.PdfRenderer
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.util.Base64
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.URL
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager

class ArquivotecaTlsModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("ArquivotecaTls")

    AsyncFunction("request") { address: String, method: String, headers: Map<String, String>,
                              body: String?, fingerprint: String, destination: String? ->
      val url = URL(address)
      require(url.protocol == "https" && url.userInfo == null)
      require(fingerprint.isEmpty() || fingerprint.matches(Regex("[a-f0-9]{64}")))
      val expected = fingerprint.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
      val trust = object : X509TrustManager {
        override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
        override fun checkClientTrusted(chain: Array<X509Certificate>?, authType: String?) {
          throw CertificateException("Client TLS certificates are unsupported")
        }
        override fun checkServerTrusted(chain: Array<X509Certificate>?, authType: String?) {
          val leaf = chain?.firstOrNull() ?: throw CertificateException("Missing server certificate")
          leaf.checkValidity()
          val digest = MessageDigest.getInstance("SHA-256").digest(leaf.encoded)
          if (!MessageDigest.isEqual(expected, digest)) throw CertificateException("TLS fingerprint mismatch")
        }
      }
      val context = SSLContext.getInstance("TLS").apply { init(null, arrayOf(trust), null) }
      val connection = url.openConnection(java.net.Proxy.NO_PROXY) as HttpsURLConnection
      try {
        if (fingerprint.isNotEmpty()) {
          connection.sslSocketFactory = context.socketFactory
          connection.setHostnameVerifier { _, session ->
            val cert = session.peerCertificates.firstOrNull()
            cert != null && MessageDigest.isEqual(expected,
              MessageDigest.getInstance("SHA-256").digest(cert.encoded))
          }
        }
        connection.instanceFollowRedirects = false
        connection.connectTimeout = 8000
        connection.readTimeout = 30000
        connection.requestMethod = method
        headers.forEach { (name, value) -> connection.setRequestProperty(name, value) }
        if (body != null) {
          val bytes = Base64.decode(body, Base64.DEFAULT)
          connection.doOutput = true
          connection.setFixedLengthStreamingMode(bytes.size)
          connection.outputStream.use { it.write(bytes) }
        }
        val status = connection.responseCode
        val input = if (status >= 400) connection.errorStream else connection.inputStream
        val bytes = input?.use { stream ->
          if (status == 200 && destination != null) {
            val file = localFile(destination)
            file.outputStream().use { stream.copyTo(it) }
            return@use ByteArray(0)
          }
          val output = ByteArrayOutputStream()
          val buffer = ByteArray(16384)
          while (true) {
            val length = stream.read(buffer)
            if (length < 0) break
            require(output.size() + length <= 32 * 1024 * 1024) { "TLS response too large" }
            output.write(buffer, 0, length)
          }
          output.toByteArray()
        } ?: ByteArray(0)
        mapOf("status" to status, "body" to Base64.encodeToString(bytes, Base64.NO_WRAP))
      } finally {
        connection.disconnect()
      }
    }

    AsyncFunction("renderLocalPdf") { location: String, pageNumber: Int ->
      val fd = ParcelFileDescriptor.open(localFile(location), ParcelFileDescriptor.MODE_READ_ONLY)
      PdfRenderer(fd).use { renderer ->
        require(pageNumber in 1..renderer.pageCount) { "Página indisponível." }
        renderer.openPage(pageNumber - 1).use { page ->
          val scale = 1440.0 / maxOf(page.width, page.height)
          val bitmap = Bitmap.createBitmap(maxOf(1, (page.width * scale).toInt()),
            maxOf(1, (page.height * scale).toInt()), Bitmap.Config.ARGB_8888)
          try {
            bitmap.eraseColor(Color.WHITE)
            page.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
            val output = ByteArrayOutputStream()
            bitmap.compress(Bitmap.CompressFormat.PNG, 100, output)
            Base64.encodeToString(output.toByteArray(), Base64.NO_WRAP)
          } finally {
            bitmap.recycle()
          }
        }
      }
    }
  }

  private fun localFile(location: String): File {
    val uri = Uri.parse(location)
    require(uri.scheme == "file")
    return File(requireNotNull(uri.path))
  }
}
