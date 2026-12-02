#!/bin/zsh
# Remplace le fond d'une prise face caméra par l'anthracite du design performance (#262523 et sa lueur terracotta).
# Détourage : Vision de macOS (VNGeneratePersonSegmentationRequest), rien à télécharger. ~4 s de calcul par seconde de prise.
# Usage : fond-prise.sh <prise.mov> <sortie.mp4>   puis la sortie devient la "source" du -montage.json.
set -e
ici=${0:A:h}; prise=$1; sortie=$2; tmp=$(mktemp -d)
swiftc -O "$ici/masque-personne.swift" -o "$tmp/masque" 2>/dev/null
G="exp(-((X-W*0.62)*(X-W*0.62)+(Y-H*0.28)*(Y-H*0.28))/(2*(W*0.42)*(W*0.42)))"
ffmpeg -v error -y -f lavfi -i "color=c=black:s=1080x1920" -frames:v 1 -vf "geq=r='34+70*$G':g='33+34*$G':b='31+18*$G'" "$tmp/fond.png"
"$tmp/masque" "$prise" 540 960 accurate > "$tmp/masque.gray"
ffmpeg -v error -y -i "$prise" -f rawvideo -pix_fmt gray -s 540x960 -r 30 -i "$tmp/masque.gray" -loop 1 -i "$tmp/fond.png" \
  -filter_complex "[1:v]tmix=frames=3,scale=1080:1920:flags=bicubic,gblur=sigma=1.5,format=gray[m];[0:v]format=yuv420p[v];[v][m]alphamerge[fg];[2:v]format=yuv420p[bg];[bg][fg]overlay=shortest=1:format=auto,format=yuv420p[o]" \
  -map "[o]" -map 0:a -c:v libx264 -crf 17 -preset medium -c:a copy -shortest "$sortie"
rm "$tmp/masque" "$tmp/fond.png" "$tmp/masque.gray"; rmdir "$tmp"; echo "fond remplacé : $sortie"
