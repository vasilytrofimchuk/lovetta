import UserNotifications
import UniformTypeIdentifiers

/// Puts her photo into the notification (#1587): the push carries its address in `image` and
/// `mutable-content`, this downloads it before the notification is shown. Without it, or if the
/// download fails, the notification arrives as plain text.
class NotificationService: UNNotificationServiceExtension {
    private var deliver: ((UNNotificationContent) -> Void)?
    private var content: UNMutableNotificationContent?

    override func didReceive(_ request: UNNotificationRequest, withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void) {
        deliver = contentHandler
        content = request.content.mutableCopy() as? UNMutableNotificationContent
        guard let content = content,
              let address = request.content.userInfo["image"] as? String,
              let url = URL(string: address), url.scheme == "https" else {
            contentHandler(request.content)
            return
        }
        URLSession.shared.downloadTask(with: url) { [weak self] file, response, _ in
            if let file = file, let type = response?.mimeType.flatMap({ UTType(mimeType: $0) }), type.conforms(to: .image) {
                let target = FileManager.default.temporaryDirectory
                    .appendingPathComponent(UUID().uuidString)
                    .appendingPathExtension(type.preferredFilenameExtension ?? "jpg")
                if (try? FileManager.default.moveItem(at: file, to: target)) != nil,
                   let photo = try? UNNotificationAttachment(identifier: "photo", url: target, options: nil) {
                    content.attachments = [photo]
                }
            }
            self?.finish()
        }.resume()
    }

    override func serviceExtensionTimeWillExpire() {
        finish()
    }

    private func finish() {
        if let content = content { deliver?(content) }
        deliver = nil
    }
}
