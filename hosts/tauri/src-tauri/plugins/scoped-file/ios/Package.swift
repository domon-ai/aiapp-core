// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "tauri-plugin-scoped-file",
    platforms: [
        .iOS(.v14)
    ],
    products: [
        .library(
            name: "tauri-plugin-scoped-file",
            type: .static,
            targets: ["tauri-plugin-scoped-file"]
        )
    ],
    dependencies: [
        .package(name: "Tauri", path: "../.tauri/tauri-api")
    ],
    targets: [
        .target(
            name: "tauri-plugin-scoped-file",
            dependencies: [
                .product(name: "Tauri", package: "Tauri")
            ],
            path: "Sources"
        )
    ]
)
