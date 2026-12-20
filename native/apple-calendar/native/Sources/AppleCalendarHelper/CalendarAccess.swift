import EventKit

/// Cherry Studio's calendar authorization, as the helper reports it to Main and the settings page.
enum CalendarAccessStatus: String, Sendable {
    case notDetermined = "not-determined"
    case fullAccess = "full-access"
    case writeOnly = "write-only"
    case denied
    case restricted

    init(_ status: EKAuthorizationStatus) {
        switch status {
        case .notDetermined: self = .notDetermined
        case .fullAccess: self = .fullAccess
        case .writeOnly: self = .writeOnly
        case .restricted: self = .restricted
        case .denied: self = .denied
        // macOS 14 reports `.fullAccess`; the deprecated `.authorized` means the same.
        case .authorized: self = .fullAccess
        @unknown default: self = .denied
        }
    }

    /// What the model should tell the user when a tool cannot read the calendar.
    ///
    /// Tools never request access themselves: a prompt must come from the user's click in Cherry Studio,
    /// and an unattended run has nobody to answer it.
    var guidance: String? {
        switch self {
        case .fullAccess:
            return nil
        case .notDetermined:
            return
                "Cherry Studio has not been granted calendar access yet. Tell the user to open Extensions in Cherry Studio, go to My Extensions > MCP, select @cherry/apple-calendar, and grant calendar access there, then try again. Do not make up events."
        case .denied:
            return
                "Calendar access for Cherry Studio was denied, and macOS will not ask again. Tell the user to turn on Cherry Studio in System Settings > Privacy & Security > Calendars, then try again. Do not make up events."
        case .writeOnly:
            return
                "macOS only lets Cherry Studio add calendar events, but these tools need Full Access, even to add one. Tell the user to change Cherry Studio to Full Access in System Settings > Privacy & Security > Calendars, then try again. Do not make up events."
        case .restricted:
            return
                "Calendar access is restricted by a device management policy, and Cherry Studio cannot change it. Tell the user to contact their administrator. Do not make up events."
        }
    }
}
