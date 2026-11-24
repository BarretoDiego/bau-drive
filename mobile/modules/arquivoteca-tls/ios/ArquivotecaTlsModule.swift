import CryptoKit
import ExpoModulesCore
import Foundation
import PDFKit
import Security

private final class PinnedSession: NSObject, URLSessionTaskDelegate {
  let fingerprint: String

  init(_ fingerprint: String) {
    self.fingerprint = fingerprint
  }

  func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                  completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
    if fingerprint.isEmpty {
      completionHandler(.performDefaultHandling, nil)
      return
    }
    guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
          let trust = challenge.protectionSpace.serverTrust,
          let leaf = (SecTrustCopyCertificateChain(trust) as? [SecCertificate])?.first else {
      completionHandler(.cancelAuthenticationChallenge, nil)
      return
    }
    let digest = SHA256.hash(data: SecCertificateCopyData(leaf) as Data)
      .map { String(format: "%02x", $0) }.joined()
    guard digest == fingerprint else {
      completionHandler(.cancelAuthenticationChallenge, nil)
      return
    }
    completionHandler(.useCredential, URLCredential(trust: trust))
  }

  func urlSession(_ session: URLSession, task: URLSessionTask,
                  willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                  completionHandler: @escaping (URLRequest?) -> Void) {
    completionHandler(nil)
  }
}

public class ArquivotecaTlsModule: Module {
  public func definition() -> ModuleDefinition {
    Name("ArquivotecaTls")

    AsyncFunction("request") { (address: String, method: String, headers: [String: String],
                                body: String?, fingerprint: String, destination: String?, promise: Promise) in
      guard let url = URL(string: address), url.scheme == "https", url.host != nil, url.user == nil,
            fingerprint.isEmpty || fingerprint.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil else {
        promise.reject("ERR_TLS_PIN", "Invalid pinned TLS endpoint")
        return
      }
      var request = URLRequest(url: url, timeoutInterval: 30)
      request.httpMethod = method
      request.allHTTPHeaderFields = headers
      request.httpBody = body.flatMap { Data(base64Encoded: $0) }
      let config = URLSessionConfiguration.ephemeral
      config.httpShouldSetCookies = false
      config.urlCache = nil
      let session = URLSession(configuration: config, delegate: PinnedSession(fingerprint), delegateQueue: nil)
      if let destination, let file = URL(string: destination), file.isFileURL {
        session.downloadTask(with: request) { temporary, response, error in
          defer { session.finishTasksAndInvalidate() }
          guard let response = response as? HTTPURLResponse, let temporary, error == nil else {
            promise.reject("ERR_DOWNLOAD", error?.localizedDescription ?? "Download failed")
            return
          }
          do {
            if response.statusCode == 200 { try FileManager.default.moveItem(at: temporary, to: file) }
            promise.resolve(["status": response.statusCode, "body": ""])
          } catch {
            promise.reject("ERR_DOWNLOAD", error.localizedDescription)
          }
        }.resume()
      } else {
        session.dataTask(with: request) { data, response, error in
          defer { session.finishTasksAndInvalidate() }
          guard let response = response as? HTTPURLResponse, let data, error == nil else {
            promise.reject("ERR_TLS_PIN", error?.localizedDescription ?? "TLS request failed")
            return
          }
          guard data.count <= 32 * 1024 * 1024 else {
            promise.reject("ERR_TLS_SIZE", "TLS response too large")
            return
          }
          promise.resolve(["status": response.statusCode, "body": data.base64EncodedString()])
        }.resume()
      }
    }

    AsyncFunction("renderLocalPdf") { (location: String, pageNumber: Int, promise: Promise) in
      guard let file = URL(string: location), file.isFileURL, let document = PDFDocument(url: file),
            pageNumber > 0, let page = document.page(at: pageNumber - 1) else {
        promise.reject("ERR_PDF_PAGE", "Página indisponível.")
        return
      }
      let size = page.bounds(for: .mediaBox).size
      let scale = 1440 / max(1, max(size.width, size.height))
      if let png = page.thumbnail(of: CGSize(width: max(1, size.width * scale),
                                            height: max(1, size.height * scale)), for: .mediaBox).pngData() {
        promise.resolve(png.base64EncodedString())
      } else {
        promise.reject("ERR_PDF_PAGE", "Página indisponível.")
      }
    }
  }
}
