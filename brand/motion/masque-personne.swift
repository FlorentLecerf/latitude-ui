// Lit une vidéo, détoure la personne image par image (Vision, macOS), écrit les masques
// en niveaux de gris bruts (W x H, 8 bits) sur la sortie standard.
// Usage : swift masque.swift <video> <W> <H> [accurate|balanced]
import AVFoundation
import Vision
import CoreImage
import Foundation

let args = CommandLine.arguments
let url = URL(fileURLWithPath: args[1])
let W = Int(args[2])!, H = Int(args[3])!
let quality: VNGeneratePersonSegmentationRequest.QualityLevel = (args.count > 4 && args[4] == "balanced") ? .balanced : .accurate

let asset = AVURLAsset(url: url)
let track = asset.tracks(withMediaType: .video)[0]
let reader = try! AVAssetReader(asset: asset)
let out = AVAssetReaderTrackOutput(track: track, outputSettings: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarFullRange])
out.alwaysCopiesSampleData = false
reader.add(out)
reader.startReading()

let req = VNGeneratePersonSegmentationRequest()
req.qualityLevel = quality
req.outputPixelFormat = kCVPixelFormatType_OneComponent8
let ctx = CIContext(options: [.useSoftwareRenderer: false])
let cs = CGColorSpaceCreateDeviceGray()
var buf = [UInt8](repeating: 0, count: W * H)
let stdout = FileHandle.standardOutput
var n = 0
while let sb = out.copyNextSampleBuffer() {
    guard let pb = CMSampleBufferGetImageBuffer(sb) else { continue }
    let h = VNImageRequestHandler(cvPixelBuffer: pb, options: [:])
    try? h.perform([req])
    if let m = req.results?.first?.pixelBuffer {
        var img = CIImage(cvPixelBuffer: m)
        let sx = CGFloat(W) / img.extent.width, sy = CGFloat(H) / img.extent.height
        img = img.transformed(by: CGAffineTransform(scaleX: sx, y: sy))
        buf.withUnsafeMutableBytes { p in
            ctx.render(img, toBitmap: p.baseAddress!, rowBytes: W, bounds: CGRect(x: 0, y: 0, width: W, height: H), format: .L8, colorSpace: cs)
        }
    } else {
        for i in 0..<buf.count { buf[i] = 255 }
    }
    stdout.write(Data(buf))
    n += 1
    if n % 300 == 0 { FileHandle.standardError.write("\(n) images\n".data(using: .utf8)!) }
}
FileHandle.standardError.write("fini : \(n) images\n".data(using: .utf8)!)
